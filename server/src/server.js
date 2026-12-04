'use strict';

/**
 * Mòpyon standalone game server — Express + Postgres.
 *
 * Implements the 13 actions from SERVER_API.md as REST endpoints:
 *   POST /api/createroom | joinroom | findmatch | getroomstate | makemove
 *   POST /api/requestrematch | leaveroom | getleaderboard | getprofile | uploadavatar
 *   POST /api/offerdraw | acceptdraw | declinedraw
 *   GET  /api/avatar/:key
 *
 * A draw is a two-step agreement like rematch: one player offers
 * (offerdraw), the other accepts (acceptdraw) and the game ends drawn
 * (winner NULL, draw TRUE); declinedraw clears the offer. A draw changes
 * no Elo ratings and no win/loss counts.
 *
 * Identity is the client-generated playerToken (8–80 chars). No passwords.
 * The client polls GETroomstate (getroomstate) during a game — no WebSocket.
 */

const express = require('express');
const crypto = require('crypto');
const { pool } = require('./db');
const L = require('./logic');

const PORT = Number(process.env.PORT || 3000);
const PUBLIC_URL = (process.env.PUBLIC_URL || '').replace(/\/$/, ''); // e.g. https://mopyon-server.onrender.com
const STALE_WAITING_MS = 60 * 60 * 1000; // 1 hour (spec)
const FINISHED_RETENTION_MS = 24 * 60 * 60 * 1000; // finished rooms kept 24h for polling

const app = express();
app.set('trust proxy', true);
app.use(express.json({ limit: '1mb' }));

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function fail(res, status, code, message) {
  return res.status(status).json({ error: { code, message } });
}

function baseUrl(req) {
  return PUBLIC_URL || `${req.protocol}://${req.get('host')}`;
}

function avatarUrl(req, blobKey) {
  return blobKey ? `${baseUrl(req)}/api/avatar/${encodeURIComponent(blobKey)}` : null;
}

/** Public shape of a room, as the client polls it. */
function roomState(req, row) {
  return {
    code: row.code,
    status: row.status,
    turn: row.turn,
    winner: row.winner,
    winLine: row.win_line,
    host: {
      name: row.host_name,
      avatarPreset: row.host_avatar_preset,
      avatarUrl: avatarUrl(req, row.host_avatar_blob_key),
      rating: row.host_rating,
    },
    guest: row.guest_token
      ? {
          name: row.guest_name,
          avatarPreset: row.guest_avatar_preset,
          avatarUrl: avatarUrl(req, row.guest_avatar_blob_key),
          rating: row.guest_rating,
        }
      : null,
    moves: row.moves || [],
    rematchHost: row.rematch_host,
    rematchGuest: row.rematch_guest,
    drawHost: row.draw_host,
    drawGuest: row.draw_guest,
    drawOfferBy:
      row.draw_host && !row.draw_guest
        ? 'host'
        : row.draw_guest && !row.draw_host
          ? 'guest'
          : null,
    draw: row.draw,
    createdAt: row.created_at,
  };
}

/** Fetch a room row joined with both players' current ratings. */
async function getRoom(client, code) {
  const { rows } = await client.query(
    `SELECT r.*,
            hp.rating AS host_rating, gp.rating AS guest_rating
       FROM rooms r
       LEFT JOIN players hp ON hp.player_token = r.host_token
       LEFT JOIN players gp ON gp.player_token = r.guest_token
      WHERE r.code = $1`,
    [code]
  );
  return rows[0] || null;
}

/** Which seat ('host' | 'guest') does this token hold in the room? null if not a member. */
function seatOf(row, playerToken) {
  if (row.host_token === playerToken) return 'host';
  if (row.guest_token === playerToken) return 'guest';
  return null;
}

/**
 * Create the player if new, otherwise refresh name/avatar from the request.
 * Only fields actually provided are updated.
 */
async function upsertPlayer(client, token, name, avatarPreset, avatarBlobKey) {
  await client.query(
    `INSERT INTO players (player_token, name, avatar_preset, avatar_blob_key)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (player_token) DO UPDATE SET
       name = EXCLUDED.name,
       avatar_preset = COALESCE(EXCLUDED.avatar_preset, players.avatar_preset),
       avatar_blob_key = COALESCE(EXCLUDED.avatar_blob_key, players.avatar_blob_key),
       updated_at = now()`,
    [token, name, avatarPreset ?? null, avatarBlobKey ?? null]
  );
}

/** Apply the Elo result of a finished game (winnerSeat 'host'|'guest'). */
async function applyGameResult(client, row, winnerSeat) {
  const winnerToken = winnerSeat === 'host' ? row.host_token : row.guest_token;
  const loserToken = winnerSeat === 'host' ? row.guest_token : row.host_token;
  const { rows } = await client.query(
    'SELECT player_token, rating FROM players WHERE player_token = ANY($1)',
    [[winnerToken, loserToken]]
  );
  const byToken = Object.fromEntries(rows.map((r) => [r.player_token, r.rating]));
  const next = L.applyElo(byToken[winnerToken], byToken[loserToken]);
  await client.query(
    'UPDATE players SET rating = $2, wins = wins + 1, updated_at = now() WHERE player_token = $1',
    [winnerToken, next.winnerRating]
  );
  await client.query(
    'UPDATE players SET rating = $2, losses = losses + 1, updated_at = now() WHERE player_token = $1',
    [loserToken, next.loserRating]
  );
}

/** Delete stale waiting rooms (>1h) and old finished rooms (>24h). */
async function cleanupStaleRooms(client) {
  await client.query(
    `DELETE FROM rooms
      WHERE (status = 'waiting' AND created_at < now() - ($1 || ' milliseconds')::interval)
         OR (status = 'finished' AND updated_at < now() - ($2 || ' milliseconds')::interval)`,
    [STALE_WAITING_MS, FINISHED_RETENTION_MS]
  );
}

/** Insert a new waiting room with a fresh unique code (retries on collision). */
async function insertWaitingRoom(client, token, name, avatarPreset, avatarBlobKey) {
  for (let attempt = 0; attempt < 10; attempt++) {
    const code = L.generateRoomCode(6);
    try {
      const { rows } = await client.query(
        `INSERT INTO rooms (code, host_token, host_name, host_avatar_preset, host_avatar_blob_key, status, turn)
         VALUES ($1, $2, $3, $4, $5, 'waiting', 'host') RETURNING code`,
        [code, token, name, avatarPreset ?? null, avatarBlobKey ?? null]
      );
      return rows[0].code;
    } catch (err) {
      if (err.code !== '23505') throw err; // only retry on code collision
    }
  }
  throw new Error('could not allocate a unique room code');
}

/** Turn a waiting room into a started game by seating the guest. */
async function seatGuest(client, row, token, name, avatarPreset, avatarBlobKey) {
  await client.query(
    `UPDATE rooms SET guest_token = $2, guest_name = $3,
       guest_avatar_preset = $4, guest_avatar_blob_key = $5,
       status = 'playing', updated_at = now() WHERE code = $1`,
    [row.code, token, name, avatarPreset ?? null, avatarBlobKey ?? null]
  );
}

// Wrap an async handler so rejections reach the error middleware.
const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res)).catch(next);

// ---------------------------------------------------------------------------
// Health / info
// ---------------------------------------------------------------------------

app.get('/health', (req, res) => res.json({ ok: true, service: 'mopyon-server' }));

app.get('/', (req, res) =>
  res.json({
    service: 'mopyon-server',
    actions: [
      'createroom', 'joinroom', 'findmatch', 'getroomstate', 'makemove',
      'requestrematch', 'leaveroom', 'getleaderboard', 'getprofile', 'uploadavatar',
      'offerdraw', 'acceptdraw', 'declinedraw',
    ],
    docs: 'POST /api/<action> with a JSON body; see SERVER_API.md',
  })
);

// ---------------------------------------------------------------------------
// 1. createroom
// ---------------------------------------------------------------------------

app.post(
  '/api/createroom',
  wrap(async (req, res) => {
    const err = L.validateProfileFields(req.body);
    if (err) return fail(res, 400, 'VALIDATION_ERROR', err);
    const { playerToken, name, avatarPreset, avatarBlobKey } = req.body;

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await cleanupStaleRooms(client);
      await upsertPlayer(client, playerToken, name, avatarPreset, avatarBlobKey);
      const code = await insertWaitingRoom(client, playerToken, name, avatarPreset, avatarBlobKey);
      const row = await getRoom(client, code);
      await client.query('COMMIT');
      return res.status(201).json(roomState(req, row));
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }
  })
);

// ---------------------------------------------------------------------------
// 2. joinroom
// ---------------------------------------------------------------------------

app.post(
  '/api/joinroom',
  wrap(async (req, res) => {
    const err =
      L.validateProfileFields(req.body) || L.validateRoomCode(req.body.code);
    if (err) return fail(res, 400, 'VALIDATION_ERROR', err);
    const { playerToken, name, avatarPreset, avatarBlobKey, code } = req.body;

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await cleanupStaleRooms(client);
      const row = await client.query(
        'SELECT * FROM rooms WHERE code = $1 FOR UPDATE',
        [code]
      );
      const room = row.rows[0];
      if (!room) {
        await client.query('ROLLBACK');
        return fail(res, 404, 'ROOM_NOT_FOUND', `no room with code ${code}`);
      }
      if (room.host_token === playerToken) {
        await client.query('ROLLBACK');
        return fail(res, 409, 'CANNOT_JOIN_OWN_ROOM', 'you cannot join your own room');
      }
      if (room.status !== 'waiting' || room.guest_token) {
        await client.query('ROLLBACK');
        return fail(
          res, 409,
          room.status === 'waiting' ? 'ROOM_FULL' : 'ROOM_STARTED',
          room.status === 'waiting' ? 'room is full' : 'game has already started'
        );
      }
      await upsertPlayer(client, playerToken, name, avatarPreset, avatarBlobKey);
      await seatGuest(client, room, playerToken, name, avatarPreset, avatarBlobKey);
      const fresh = await getRoom(client, code);
      await client.query('COMMIT');
      return res.json(roomState(req, fresh));
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }
  })
);

// ---------------------------------------------------------------------------
// 3. findmatch — oldest open waiting room from another player, else create one
// ---------------------------------------------------------------------------

app.post(
  '/api/findmatch',
  wrap(async (req, res) => {
    const err = L.validateProfileFields(req.body);
    if (err) return fail(res, 400, 'VALIDATION_ERROR', err);
    const { playerToken, name, avatarPreset, avatarBlobKey } = req.body;

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await cleanupStaleRooms(client);
      await upsertPlayer(client, playerToken, name, avatarPreset, avatarBlobKey);

      const open = await client.query(
        `SELECT * FROM rooms
          WHERE status = 'waiting' AND host_token <> $1
          ORDER BY created_at ASC LIMIT 1 FOR UPDATE`,
        [playerToken]
      );

      let code;
      let matched = false;
      if (open.rows[0]) {
        code = open.rows[0].code;
        await seatGuest(client, open.rows[0], playerToken, name, avatarPreset, avatarBlobKey);
        matched = true;
      } else {
        code = await insertWaitingRoom(client, playerToken, name, avatarPreset, avatarBlobKey);
      }
      const row = await getRoom(client, code);
      await client.query('COMMIT');
      return res.json({ ...roomState(req, row), matched });
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }
  })
);

// ---------------------------------------------------------------------------
// 4. getroomstate (polling)
// ---------------------------------------------------------------------------

app.post(
  '/api/getroomstate',
  wrap(async (req, res) => {
    const err =
      L.validateRoomCode(req.body.code) || L.validatePlayerToken(req.body.playerToken);
    if (err) return fail(res, 400, 'VALIDATION_ERROR', err);
    const { code, playerToken } = req.body;

    const row = await getRoom(pool, code);
    if (!row) return fail(res, 404, 'ROOM_NOT_FOUND', `no room with code ${code}`);
    if (!seatOf(row, playerToken)) {
      return fail(res, 403, 'NOT_IN_ROOM', 'you are not a member of this room');
    }
    return res.json(roomState(req, row));
  })
);

// ---------------------------------------------------------------------------
// 5. makemove
// ---------------------------------------------------------------------------

app.post(
  '/api/makemove',
  wrap(async (req, res) => {
    const err =
      L.validateRoomCode(req.body.code) ||
      L.validatePlayerToken(req.body.playerToken) ||
      L.validateCoord(req.body.x, 'x') ||
      L.validateCoord(req.body.y, 'y');
    if (err) return fail(res, 400, 'VALIDATION_ERROR', err);
    const { code, playerToken, x, y } = req.body;

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const { rows } = await client.query(
        'SELECT * FROM rooms WHERE code = $1 FOR UPDATE',
        [code]
      );
      const room = rows[0];
      if (!room) {
        await client.query('ROLLBACK');
        return fail(res, 404, 'ROOM_NOT_FOUND', `no room with code ${code}`);
      }
      const seat = seatOf(room, playerToken);
      if (!seat) {
        await client.query('ROLLBACK');
        return fail(res, 403, 'NOT_IN_ROOM', 'you are not a member of this room');
      }
      if (room.status === 'waiting') {
        await client.query('ROLLBACK');
        return fail(res, 409, 'GAME_NOT_STARTED', 'waiting for an opponent');
      }
      if (room.status === 'finished') {
        await client.query('ROLLBACK');
        return fail(res, 409, 'GAME_FINISHED', 'game is already over');
      }
      // Spec: out-of-turn AND duplicate-cell moves are rejected with NOT_YOUR_TURN.
      if (room.turn !== seat) {
        await client.query('ROLLBACK');
        return fail(res, 409, 'NOT_YOUR_TURN', 'it is not your turn');
      }
      const moves = room.moves || [];
      if (moves.some((m) => m.x === x && m.y === y)) {
        await client.query('ROLLBACK');
        return fail(res, 409, 'NOT_YOUR_TURN', 'cell is already occupied');
      }

      moves.push({ x, y, player: seat });
      const winLine = L.checkWin(moves, x, y, seat);
      const nextTurn = seat === 'host' ? 'guest' : 'host';

      if (winLine) {
        await client.query(
          `UPDATE rooms SET moves = $2, status = 'finished', winner = $3,
             win_line = $4, draw_host = FALSE, draw_guest = FALSE, updated_at = now() WHERE code = $1`,
          [code, JSON.stringify(moves), seat, JSON.stringify(winLine)]
        );
        await applyGameResult(client, room, seat);
      } else {
        // A move lapses any pending draw offer — play continues.
        await client.query(
          'UPDATE rooms SET moves = $2, turn = $3, draw_host = FALSE, draw_guest = FALSE, updated_at = now() WHERE code = $1',
          [code, JSON.stringify(moves), nextTurn]
        );
      }
      const fresh = await getRoom(client, code);
      await client.query('COMMIT');
      return res.json(roomState(req, fresh));
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }
  })
);

// ---------------------------------------------------------------------------
// 6. requestrematch — both agree => board resets, same X/O seats
// ---------------------------------------------------------------------------

app.post(
  '/api/requestrematch',
  wrap(async (req, res) => {
    const err =
      L.validateRoomCode(req.body.code) || L.validatePlayerToken(req.body.playerToken);
    if (err) return fail(res, 400, 'VALIDATION_ERROR', err);
    const { code, playerToken } = req.body;

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const { rows } = await client.query(
        'SELECT * FROM rooms WHERE code = $1 FOR UPDATE',
        [code]
      );
      const room = rows[0];
      if (!room) {
        await client.query('ROLLBACK');
        return fail(res, 404, 'ROOM_NOT_FOUND', `no room with code ${code}`);
      }
      const seat = seatOf(room, playerToken);
      if (!seat) {
        await client.query('ROLLBACK');
        return fail(res, 403, 'NOT_IN_ROOM', 'you are not a member of this room');
      }
      if (room.status !== 'finished') {
        await client.query('ROLLBACK');
        return fail(res, 409, 'GAME_NOT_FINISHED', 'rematch is only possible after the game ends');
      }
      const rematchHost = room.rematch_host || seat === 'host';
      const rematchGuest = room.rematch_guest || seat === 'guest';

      if (rematchHost && rematchGuest) {
        // Both agreed: reset the board, host (X) moves first again.
        // Ratings were already updated when the game finished — not again here.
        await client.query(
          `UPDATE rooms SET moves = '[]'::jsonb, turn = 'host', status = 'playing',
             winner = NULL, win_line = NULL, rematch_host = FALSE, rematch_guest = FALSE,
             draw_host = FALSE, draw_guest = FALSE, draw = FALSE,
             updated_at = now() WHERE code = $1`,
          [code]
        );
      } else {
        await client.query(
          'UPDATE rooms SET rematch_host = $2, rematch_guest = $3, updated_at = now() WHERE code = $1',
          [code, rematchHost, rematchGuest]
        );
      }
      const fresh = await getRoom(client, code);
      await client.query('COMMIT');
      return res.json(roomState(req, fresh));
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }
  })
);

// ---------------------------------------------------------------------------
// 6b. Draw offers — one player offers (offerdraw); the other accepts
//      (acceptdraw) and the game ends drawn, or declines (declinedraw).
//      A draw changes no Elo ratings and no win/loss counts.
//      Shared handler shape: load the room, check membership + status.
// ---------------------------------------------------------------------------

/** Load a room row FOR UPDATE and check the caller is a member. Returns { room, seat } or sends the error. */
async function loadMemberRoom(client, res, code, playerToken) {
  const { rows } = await client.query('SELECT * FROM rooms WHERE code = $1 FOR UPDATE', [code]);
  const room = rows[0];
  if (!room) {
    await client.query('ROLLBACK');
    fail(res, 404, 'ROOM_NOT_FOUND', `no room with code ${code}`);
    return null;
  }
  const seat = seatOf(room, playerToken);
  if (!seat) {
    await client.query('ROLLBACK');
    fail(res, 403, 'NOT_IN_ROOM', 'you are not a member of this room');
    return null;
  }
  return { room, seat };
}

app.post(
  '/api/offerdraw',
  wrap(async (req, res) => {
    const err =
      L.validateRoomCode(req.body.code) || L.validatePlayerToken(req.body.playerToken);
    if (err) return fail(res, 400, 'VALIDATION_ERROR', err);
    const { code, playerToken } = req.body;

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const loaded = await loadMemberRoom(client, res, code, playerToken);
      if (!loaded) return;
      const { room, seat } = loaded;
      if (room.status !== 'playing') {
        await client.query('ROLLBACK');
        return fail(res, 409, 'GAME_NOT_PLAYING', 'a draw can only be offered during a game');
      }
      const otherSeat = seat === 'host' ? 'guest' : 'host';
      const otherFlag = otherSeat === 'host' ? room.draw_host : room.draw_guest;
      if (otherFlag) {
        // The opponent already offered: offering back is agreement — game drawn.
        await client.query(
          `UPDATE rooms SET status = 'finished', winner = NULL, win_line = NULL,
             draw = TRUE, draw_host = FALSE, draw_guest = FALSE, updated_at = now() WHERE code = $1`,
          [code]
        );
      } else {
        const col = seat === 'host' ? 'draw_host' : 'draw_guest';
        await client.query(
          `UPDATE rooms SET ${col} = TRUE, updated_at = now() WHERE code = $1`,
          [code]
        );
      }
      const fresh = await getRoom(client, code);
      await client.query('COMMIT');
      return res.json(roomState(req, fresh));
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }
  })
);

app.post(
  '/api/acceptdraw',
  wrap(async (req, res) => {
    const err =
      L.validateRoomCode(req.body.code) || L.validatePlayerToken(req.body.playerToken);
    if (err) return fail(res, 400, 'VALIDATION_ERROR', err);
    const { code, playerToken } = req.body;

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const loaded = await loadMemberRoom(client, res, code, playerToken);
      if (!loaded) return;
      const { room, seat } = loaded;
      if (room.status !== 'playing') {
        await client.query('ROLLBACK');
        return fail(res, 409, 'GAME_NOT_PLAYING', 'a draw can only be accepted during a game');
      }
      const otherSeat = seat === 'host' ? 'guest' : 'host';
      const otherFlag = otherSeat === 'host' ? room.draw_host : room.draw_guest;
      const ownFlag = seat === 'host' ? room.draw_host : room.draw_guest;
      if (!otherFlag) {
        await client.query('ROLLBACK');
        return fail(
          res,
          409,
          'DRAW_NOT_OFFERED',
          ownFlag ? 'you offered the draw — wait for your opponent to accept' : 'no draw has been offered'
        );
      }
      // Both seats agreed: the game ends drawn. No Elo change.
      await client.query(
        `UPDATE rooms SET status = 'finished', winner = NULL, win_line = NULL,
           draw = TRUE, draw_host = FALSE, draw_guest = FALSE, updated_at = now() WHERE code = $1`,
        [code]
      );
      const fresh = await getRoom(client, code);
      await client.query('COMMIT');
      return res.json(roomState(req, fresh));
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }
  })
);

app.post(
  '/api/declinedraw',
  wrap(async (req, res) => {
    const err =
      L.validateRoomCode(req.body.code) || L.validatePlayerToken(req.body.playerToken);
    if (err) return fail(res, 400, 'VALIDATION_ERROR', err);
    const { code, playerToken } = req.body;

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const loaded = await loadMemberRoom(client, res, code, playerToken);
      if (!loaded) return;
      const { room } = loaded;
      if (room.status !== 'playing') {
        await client.query('ROLLBACK');
        return fail(res, 409, 'GAME_NOT_PLAYING', 'there is no draw offer to decline');
      }
      // Idempotent: clearing flags when nothing is pending is a no-op success.
      await client.query(
        'UPDATE rooms SET draw_host = FALSE, draw_guest = FALSE, updated_at = now() WHERE code = $1',
        [code]
      );
      const fresh = await getRoom(client, code);
      await client.query('COMMIT');
      return res.json(roomState(req, fresh));
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }
  })
);

// ---------------------------------------------------------------------------
// 7. leaveroom — waiting room is abandoned; a game in progress is forfeited
// ---------------------------------------------------------------------------

app.post(
  '/api/leaveroom',
  wrap(async (req, res) => {
    const err =
      L.validateRoomCode(req.body.code) || L.validatePlayerToken(req.body.playerToken);
    if (err) return fail(res, 400, 'VALIDATION_ERROR', err);
    const { code, playerToken } = req.body;

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const { rows } = await client.query(
        'SELECT * FROM rooms WHERE code = $1 FOR UPDATE',
        [code]
      );
      const room = rows[0];
      if (!room) {
        await client.query('ROLLBACK');
        return fail(res, 404, 'ROOM_NOT_FOUND', `no room with code ${code}`);
      }
      const seat = seatOf(room, playerToken);
      if (!seat) {
        await client.query('ROLLBACK');
        return fail(res, 403, 'NOT_IN_ROOM', 'you are not a member of this room');
      }

      if (room.status === 'waiting') {
        await client.query('DELETE FROM rooms WHERE code = $1', [code]);
        await client.query('COMMIT');
        return res.json({ ok: true, code, left: true });
      }
      if (room.status === 'playing') {
        // Forfeit: opponent wins, counts as a loss for Elo.
        const winnerSeat = seat === 'host' ? 'guest' : 'host';
        await client.query(
          `UPDATE rooms SET status = 'finished', winner = $2, updated_at = now()
            WHERE code = $1`,
          [code, winnerSeat]
        );
        await applyGameResult(client, room, winnerSeat);
        const fresh = await getRoom(client, code);
        await client.query('COMMIT');
        return res.json({ ...roomState(req, fresh), forfeited: true });
      }
      // Already finished: nothing to forfeit.
      const fresh = await getRoom(client, code);
      await client.query('COMMIT');
      return res.json({ ...roomState(req, fresh), left: true });
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }
  })
);

// ---------------------------------------------------------------------------
// 8. getleaderboard (Klasman)
// ---------------------------------------------------------------------------

app.post(
  '/api/getleaderboard',
  wrap(async (req, res) => {
    const err =
      L.validatePlayerToken(req.body.playerToken) || L.validateLimit(req.body.limit);
    if (err) return fail(res, 400, 'VALIDATION_ERROR', err);
    const { playerToken } = req.body;
    const limit = req.body.limit ?? 50;

    const top = await pool.query(
      `SELECT player_token, name, avatar_preset, avatar_blob_key, rating, wins, losses
         FROM players ORDER BY rating DESC, wins DESC, name ASC LIMIT $1`,
      [limit]
    );
    const me = await pool.query(
      'SELECT rating, wins, losses FROM players WHERE player_token = $1',
      [playerToken]
    );
    let you = null;
    if (me.rows[0]) {
      const rank = await pool.query(
        'SELECT COUNT(*)::int AS n FROM players WHERE rating > $1',
        [me.rows[0].rating]
      );
      you = {
        rank: rank.rows[0].n + 1,
        rating: me.rows[0].rating,
        wins: me.rows[0].wins,
        losses: me.rows[0].losses,
      };
    }
    return res.json({
      leaderboard: top.rows.map((p) => ({
        name: p.name,
        avatarPreset: p.avatar_preset,
        avatarUrl: avatarUrl(req, p.avatar_blob_key),
        rating: p.rating,
        wins: p.wins,
        losses: p.losses,
      })),
      you,
    });
  })
);

// ---------------------------------------------------------------------------
// 9. getprofile — restore name/avatar after local storage was cleared
// ---------------------------------------------------------------------------

app.post(
  '/api/getprofile',
  wrap(async (req, res) => {
    const err = L.validatePlayerToken(req.body.playerToken);
    if (err) return fail(res, 400, 'VALIDATION_ERROR', err);
    const { rows } = await pool.query(
      'SELECT * FROM players WHERE player_token = $1',
      [req.body.playerToken]
    );
    const p = rows[0];
    if (!p) return fail(res, 404, 'PLAYER_NOT_FOUND', 'no player with this token');
    return res.json({
      playerToken: p.player_token,
      name: p.name,
      avatarPreset: p.avatar_preset,
      avatarBlobKey: p.avatar_blob_key,
      avatarUrl: avatarUrl(req, p.avatar_blob_key),
      rating: p.rating,
      wins: p.wins,
      losses: p.losses,
    });
  })
);

// ---------------------------------------------------------------------------
// 10. uploadavatar — photo stored as bytea in Postgres (survives restarts)
// ---------------------------------------------------------------------------

app.post(
  '/api/uploadavatar',
  wrap(async (req, res) => {
    const { playerToken, dataBase64, mimeType, name, avatarPreset } = req.body;
    const err =
      L.validatePlayerToken(playerToken) ||
      L.validateAvatarUpload(dataBase64, mimeType) ||
      (name !== undefined && name !== null ? L.validateName(name) : null) ||
      L.validateAvatarPreset(avatarPreset);
    if (err) return fail(res, 400, 'VALIDATION_ERROR', err);

    const blobKey = `av_${crypto.randomBytes(12).toString('hex')}`;
    const bytes = Buffer.from(dataBase64, 'base64');

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        'INSERT INTO avatars (blob_key, data, mime_type) VALUES ($1, $2, $3)',
        [blobKey, bytes, mimeType]
      );
      // Remember the photo on the player's profile (create the player if new).
      // A name is only applied when the client actually sent one.
      await client.query(
        `INSERT INTO players (player_token, name, avatar_preset, avatar_blob_key)
         VALUES ($1, COALESCE($2, 'Joueur'), $3, $4)
         ON CONFLICT (player_token) DO UPDATE SET
           name = CASE WHEN $2 IS NULL THEN players.name ELSE $2 END,
           avatar_preset = COALESCE($3, players.avatar_preset),
           avatar_blob_key = EXCLUDED.avatar_blob_key,
           updated_at = now()`,
        [playerToken, name ?? null, avatarPreset ?? null, blobKey]
      );
      await client.query('COMMIT');
      return res.status(201).json({
        avatarBlobKey: blobKey,
        avatarUrl: avatarUrl(req, blobKey),
      });
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }
  })
);

// ---------------------------------------------------------------------------
// Avatar serving
// ---------------------------------------------------------------------------

app.get('/api/avatar/:key', async (req, res, next) => {
  try {
    const key = req.params.key;
    if (typeof key !== 'string' || key.length > 120) {
      return fail(res, 400, 'VALIDATION_ERROR', 'invalid avatar key');
    }
    const { rows } = await pool.query(
      'SELECT data, mime_type FROM avatars WHERE blob_key = $1',
      [key]
    );
    if (!rows[0]) return fail(res, 404, 'AVATAR_NOT_FOUND', 'no avatar with this key');
    res.set('Content-Type', rows[0].mime_type);
    res.set('Cache-Control', 'public, max-age=86400');
    return res.send(rows[0].data);
  } catch (e) {
    return next(e);
  }
});

// ---------------------------------------------------------------------------
// Errors / 404 / startup
// ---------------------------------------------------------------------------

app.use((req, res) => fail(res, 404, 'NOT_FOUND', `no such route: ${req.method} ${req.path}`));

app.use((err, req, res, next) => {
  if (err && err.type === 'entity.parse.failed') {
    return fail(res, 400, 'VALIDATION_ERROR', 'request body must be valid JSON');
  }
  if (err && err.type === 'entity.too.large') {
    return fail(res, 413, 'VALIDATION_ERROR', 'request body too large');
  }
  console.error('Unhandled error:', err);
  return fail(res, 500, 'INTERNAL_ERROR', 'internal server error');
});

async function start() {
  // One-off stale-room cleanup at boot, then every 10 minutes.
  try {
    await cleanupStaleRooms(pool);
  } catch (e) {
    console.error('Startup cleanup failed (will retry on requests):', e.message);
  }
  setInterval(() => {
    cleanupStaleRooms(pool).catch((e) =>
      console.error('Periodic cleanup failed:', e.message)
    );
  }, 10 * 60 * 1000).unref();

  app.listen(PORT, () => {
    console.log(`mopyon-server listening on port ${PORT}`);
    console.log(`health: http://localhost:${PORT}/health`);
  });
}

if (require.main === module) {
  start();
}

module.exports = { app };
