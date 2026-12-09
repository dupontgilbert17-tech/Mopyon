'use strict';

/**
 * Mòpyon standalone game server — Express + Postgres.
 *
 * Implements the actions from SERVER_API.md as REST endpoints:
 *   POST /api/createroom | joinroom | findmatch | getroomstate | makemove
 *   POST /api/requestrematch | leaveroom | getleaderboard | getprofile | uploadavatar
 *   POST /api/offerdraw | acceptdraw | declinedraw | sendchat
 *   POST /api/setpremiumtest | usehint
 *   POST /api/listlive | watchroom          (spectators — Dec 8, 2026)
 *   POST /api/listonline | sendchallenge | acceptchallenge | declinechallenge
 *        (online players + match requests — Dec 8, 2026)
 *   GET  /api/avatar/:key
 *
 * Spectators: rooms are public by default. The live list (listlive) shows
 * public rooms currently playing; anyone can watch one (watchroom) or watch
 * a private room with its code. Spectators are read-only: they poll the
 * same room state, never hold a seat, and cannot move, chat, or affect
 * Elo, the timer, rematch or matchmaking. Their presence is tracked in
 * room_spectators (refreshed on every watch poll) so players see a
 * spectator count ("N ap gade").
 *
 * Online players + challenges: listonline is the heartbeat — it records
 * the caller's presence and returns the players online (last_seen within
 * ~2 min), any pending challenge addressed to the caller, and the caller's
 * own outgoing challenges. sendchallenge / acceptchallenge /
 * declinechallenge move a challenge pending -> accepted (a room is created
 * with the challenger as host/X and the accepter as guest/O) / declined.
 * Unanswered challenges expire after 60s. playerToken is NEVER exposed to
 * other players — the online list uses public_id, a short public handle.
 *
 * A draw is a two-step agreement like rematch: one player offers
 * (offerdraw), the other accepts (acceptdraw) and the game ends drawn
 * (winner NULL, draw TRUE); declinedraw clears the offer. A draw changes
 * no Elo ratings and no win/loss counts.
 *
 * In-match chat (sendchat): plain-text messages (1–200 chars) stored raw
 * in chat_messages; roomState carries the last 50, oldest first, so both
 * players see them when polling getroomstate. No HTML escaping
 * server-side — the client escapes on render.
 *
 * Premium / hints (usehint, setpremiumtest): free players get 3 hints per
 * UTC day; premium players get unlimited hints (remaining = -1). The
 * $2 one-time "Mòpyon Premium" pack is unlocked for real by Google Play
 * Billing at publication — setpremiumtest is TEST-ONLY so the owner can
 * preview premium features now, and must be replaced by Play Billing
 * purchase verification before launch. It performs no payment.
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
// Spectators (Dec 8, 2026): a spectator counts while their last watchroom
// poll was within this window (poll cadence is 1.5s).
const SPECTATOR_FRESH_MS = 30 * 1000;
const SPECTATOR_PRUNE_MS = 5 * 60 * 1000; // delete spectator rows older than this
// Online presence (Dec 8, 2026): a player counts as online while their last
// heartbeat/listonline call (or in-game poll) was within this window.
const ONLINE_WINDOW_MS = 2 * 60 * 1000;
// Challenges (Dec 8, 2026): unanswered after this long, a challenge expires.
const CHALLENGE_TTL_MS = 60 * 1000;
const CHALLENGE_PRUNE_MS = 10 * 60 * 1000; // delete challenges older than this

const app = express();
app.set('trust proxy', true);
app.use(express.json({ limit: '1mb' }));

// CORS: the Android app runs in a WebView (origin https://localhost) and the
// web client may be served from another origin, so the API must answer
// cross-origin fetches. The client sends Content-Type: application/json,
// which triggers a preflight OPTIONS request — answer it directly.
// Without these headers the WebView blocks every API call (CORS), so the
// app reports the server as unavailable even while it is up.
app.use((req, res, next) => {
  res.header('Access-Control-Allow-Origin', '*');
  res.header('Access-Control-Allow-Headers', 'Content-Type');
  res.header('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});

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

/** How many spectators are currently watching this room (polled within the fresh window). */
async function spectatorCount(client, code) {
  const { rows } = await client.query(
    `SELECT COUNT(*)::int AS n FROM room_spectators
      WHERE room_code = $1 AND last_seen > now() - ($2 || ' milliseconds')::interval`,
    [code, SPECTATOR_FRESH_MS]
  );
  return rows[0] ? rows[0].n : 0;
}

/** Public shape of a room, as the client polls it. Includes the last 50 chat messages, oldest first. */
async function roomState(req, row, client = pool) {
  const { rows: chatRows } = await client.query(
    `SELECT seat, sender_name AS name, text, created_at FROM (
       SELECT * FROM chat_messages WHERE room_code = $1
        ORDER BY created_at DESC, id DESC LIMIT 50
     ) recent ORDER BY created_at ASC, id ASC`,
    [row.code]
  );
  return {
    code: row.code,
    status: row.status,
    isPrivate: !!row.is_private,
    spectatorCount: await spectatorCount(client, row.code),
    turn: row.turn,
    winner: row.winner,
    winLine: row.win_line,
    host: {
      name: row.host_name,
      avatarPreset: row.host_avatar_preset,
      avatarUrl: avatarUrl(req, row.host_avatar_blob_key),
      rating: row.host_rating,
      premium: row.host_premium,
      hintsUsed: row.host_hints_used,
      hintsDay: row.host_hints_day,
    },
    guest: row.guest_token
      ? {
          name: row.guest_name,
          avatarPreset: row.guest_avatar_preset,
          avatarUrl: avatarUrl(req, row.guest_avatar_blob_key),
          rating: row.guest_rating,
          premium: row.guest_premium,
          hintsUsed: row.guest_hints_used,
          hintsDay: row.guest_hints_day,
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
    chat: chatRows.map((m) => ({
      seat: m.seat,
      name: m.name,
      text: m.text,
      createdAt: m.created_at,
    })),
    createdAt: row.created_at,
  };
}

/** Fetch a room row joined with both players' current ratings and premium/hint state. */
async function getRoom(client, code) {
  const { rows } = await client.query(
    `SELECT r.*,
            hp.rating AS host_rating, gp.rating AS guest_rating,
            hp.premium AS host_premium, gp.premium AS guest_premium,
            hp.hints_used AS host_hints_used, gp.hints_used AS guest_hints_used,
            hp.hints_day AS host_hints_day, gp.hints_day AS guest_hints_day
       FROM rooms r
       LEFT JOIN players hp ON hp.player_token = r.host_token
       LEFT JOIN players gp ON gp.player_token = r.guest_token
      WHERE r.code = $1`,
    [code]
  );
  return rows[0] || null;
}

/** Public shape of a player profile (getprofile, setpremiumtest). */
function profileJson(req, p) {
  return {
    playerToken: p.player_token,
    name: p.name,
    avatarPreset: p.avatar_preset,
    avatarBlobKey: p.avatar_blob_key,
    avatarUrl: avatarUrl(req, p.avatar_blob_key),
    rating: p.rating,
    wins: p.wins,
    losses: p.losses,
    premium: p.premium,
    hintsUsed: p.hints_used,
    hintsDay: p.hints_day,
  };
}

/** Which seat ('host' | 'guest') does this token hold in the room? null if not a member. */
function seatOf(row, playerToken) {
  if (row.host_token === playerToken) return 'host';
  if (row.guest_token === playerToken) return 'guest';
  return null;
}

/** Short public handle for the online list / challenges (8 URL-safe chars). Never expose playerToken. */
function newPublicId() {
  return crypto.randomBytes(6).toString('base64url');
}

/**
 * Create the player if new, otherwise refresh name/avatar from the request.
 * Only fields actually provided are updated.
 * Also records presence (last_seen = now) and assigns a public_id the first
 * time the player is seen — both power the "Moun an liy" online list.
 */
async function upsertPlayer(client, token, name, avatarPreset, avatarBlobKey) {
  await client.query(
    `INSERT INTO players (player_token, name, avatar_preset, avatar_blob_key, public_id, last_seen)
     VALUES ($1, $2, $3, $4, $5, now())
     ON CONFLICT (player_token) DO UPDATE SET
       name = EXCLUDED.name,
       avatar_preset = COALESCE(EXCLUDED.avatar_preset, players.avatar_preset),
       avatar_blob_key = COALESCE(EXCLUDED.avatar_blob_key, players.avatar_blob_key),
       public_id = COALESCE(players.public_id, EXCLUDED.public_id),
       last_seen = now(),
       updated_at = now()`,
    [token, name, avatarPreset ?? null, avatarBlobKey ?? null, newPublicId()]
  );
}

/** Mark a player as recently active (presence heartbeat without changing anything else). */
async function touchPresence(client, token) {
  await client.query('UPDATE players SET last_seen = now() WHERE player_token = $1', [token]);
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

/** Delete stale waiting rooms (>1h), old finished rooms (>24h), stale spectator rows and old challenges. */
async function cleanupStaleRooms(client) {
  await client.query(
    `DELETE FROM rooms
      WHERE (status = 'waiting' AND created_at < now() - ($1 || ' milliseconds')::interval)
         OR (status = 'finished' AND updated_at < now() - ($2 || ' milliseconds')::interval)`,
    [STALE_WAITING_MS, FINISHED_RETENTION_MS]
  );
  await client.query(
    `DELETE FROM room_spectators WHERE last_seen < now() - ($1 || ' milliseconds')::interval`,
    [SPECTATOR_PRUNE_MS]
  );
  await client.query(
    `DELETE FROM challenges WHERE created_at < now() - ($1 || ' milliseconds')::interval`,
    [CHALLENGE_PRUNE_MS]
  );
}

/** Mark unanswered challenges older than the TTL as expired. Returns nothing; callers re-read afterwards. */
async function expireChallenges(client) {
  await client.query(
    `UPDATE challenges SET status = 'expired', updated_at = now()
      WHERE status = 'pending' AND created_at < now() - ($1 || ' milliseconds')::interval`,
    [CHALLENGE_TTL_MS]
  );
}

/** Insert a new waiting room with a fresh unique code (retries on collision). */
async function insertWaitingRoom(client, token, name, avatarPreset, avatarBlobKey, isPrivate = false) {
  for (let attempt = 0; attempt < 10; attempt++) {
    const code = L.generateRoomCode(6);
    try {
      const { rows } = await client.query(
        `INSERT INTO rooms (code, host_token, host_name, host_avatar_preset, host_avatar_blob_key, status, turn, is_private)
         VALUES ($1, $2, $3, $4, $5, 'waiting', 'host', $6) RETURNING code`,
        [code, token, name, avatarPreset ?? null, avatarBlobKey ?? null, !!isPrivate]
      );
      return rows[0].code;
    } catch (err) {
      if (err.code !== '23505') throw err; // only retry on code collision
    }
  }
  throw new Error('could not allocate a unique room code');
}

/**
 * Insert a room for an accepted challenge, both players seated at once:
 * the challenger hosts (X), the accepter is the guest (O), game starts
 * immediately (status 'playing', host moves first). Challenge rooms are
 * public by default, like every room unless the host makes it private.
 */
async function insertChallengeRoom(client, fromToken, toToken) {
  const { rows: players } = await client.query(
    'SELECT player_token, name, avatar_preset, avatar_blob_key FROM players WHERE player_token = ANY($1)',
    [[fromToken, toToken]]
  );
  const byToken = Object.fromEntries(players.map((p) => [p.player_token, p]));
  const host = byToken[fromToken];
  const guest = byToken[toToken];
  if (!host || !guest) throw new Error('challenge player missing');
  for (let attempt = 0; attempt < 10; attempt++) {
    const code = L.generateRoomCode(6);
    try {
      const { rows } = await client.query(
        `INSERT INTO rooms (code, host_token, host_name, host_avatar_preset, host_avatar_blob_key,
           guest_token, guest_name, guest_avatar_preset, guest_avatar_blob_key,
           status, turn, starter, is_private)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'playing', 'host', 'host', FALSE) RETURNING code`,
        [
          code,
          fromToken, host.name, host.avatar_preset ?? null, host.avatar_blob_key ?? null,
          toToken, guest.name, guest.avatar_preset ?? null, guest.avatar_blob_key ?? null,
        ]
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
      'offerdraw', 'acceptdraw', 'declinedraw', 'sendchat',
      'setpremiumtest', 'usehint',
      'listlive', 'watchroom',
      'listonline', 'sendchallenge', 'acceptchallenge', 'declinechallenge',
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
    const err =
      L.validateProfileFields(req.body) || L.validateOptionalBoolean(req.body.isPrivate);
    if (err) return fail(res, 400, 'VALIDATION_ERROR', err);
    const { playerToken, name, avatarPreset, avatarBlobKey, isPrivate } = req.body;

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await cleanupStaleRooms(client);
      await upsertPlayer(client, playerToken, name, avatarPreset, avatarBlobKey);
      const code = await insertWaitingRoom(client, playerToken, name, avatarPreset, avatarBlobKey, isPrivate);
      const row = await getRoom(client, code);
      await client.query('COMMIT');
      return res.status(201).json(await roomState(req, row, client));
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
      return res.json(await roomState(req, fresh, client));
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
          WHERE status = 'waiting' AND host_token <> $1 AND is_private = FALSE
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
      return res.json({ ...(await roomState(req, row, client)), matched });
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
    // Playing an online game counts as presence for the "Moun an liy" list.
    await pool.query('UPDATE players SET last_seen = now() WHERE player_token = $1', [playerToken]);
    return res.json(await roomState(req, row));
  })
);

// ---------------------------------------------------------------------------
// Spectators (Dec 8, 2026) — listlive + watchroom
// ---------------------------------------------------------------------------

/** Public shape of one live room for the lobby's "Match an dirèk" list (no moves, no tokens). */
function liveRoomJson(req, r) {
  return {
    code: r.code,
    status: r.status,
    host: {
      name: r.host_name,
      avatarPreset: r.host_avatar_preset,
      avatarUrl: avatarUrl(req, r.host_avatar_blob_key),
      rating: r.host_rating,
    },
    guest: r.guest_token
      ? {
          name: r.guest_name,
          avatarPreset: r.guest_avatar_preset,
          avatarUrl: avatarUrl(req, r.guest_avatar_blob_key),
          rating: r.guest_rating,
        }
      : null,
    moveCount: r.move_count,
    spectatorCount: r.spectator_count,
    createdAt: r.created_at,
  };
}

/** Shape of one challenge (incoming or outgoing) for the client. */
function challengeJson(req, c) {
  return {
    challengeId: c.id,
    fromName: c.from_name,
    fromAvatarPreset: c.from_avatar_preset,
    fromAvatarUrl: avatarUrl(req, c.from_avatar_blob_key),
    fromRating: c.from_rating,
    toName: c.to_name || null,
    status: c.status,
    roomCode: c.room_code,
    createdAt: c.created_at,
  };
}

/** One challenge row with the target's current display name joined in. */
async function challengeRow(client, id) {
  const { rows } = await client.query(
    `SELECT c.*, tp.name AS to_name
       FROM challenges c LEFT JOIN players tp ON tp.player_token = c.to_token
      WHERE c.id = $1`,
    [id]
  );
  return rows[0] || null;
}

// 13. listlive — public rooms currently in progress, newest first.
app.post(
  '/api/listlive',
  wrap(async (req, res) => {
    const err = L.validatePlayerToken(req.body.playerToken);
    if (err) return fail(res, 400, 'VALIDATION_ERROR', err);
    const { rows } = await pool.query(
      `SELECT r.code, r.status, r.created_at,
              jsonb_array_length(r.moves) AS move_count,
              (SELECT COUNT(*)::int FROM room_spectators s
                WHERE s.room_code = r.code
                  AND s.last_seen > now() - ($1 || ' milliseconds')::interval) AS spectator_count,
              r.host_name, r.host_avatar_preset, r.host_avatar_blob_key,
              hp.rating AS host_rating,
              r.guest_token, r.guest_name, r.guest_avatar_preset, r.guest_avatar_blob_key,
              gp.rating AS guest_rating
         FROM rooms r
         LEFT JOIN players hp ON hp.player_token = r.host_token
         LEFT JOIN players gp ON gp.player_token = r.guest_token
        WHERE r.status = 'playing' AND r.is_private = FALSE
        ORDER BY r.created_at DESC LIMIT 50`,
      [SPECTATOR_FRESH_MS]
    );
    return res.json({ rooms: rows.map((r) => liveRoomJson(req, r)) });
  })
);

// 14. watchroom — spectator join + poll. Read-only: the caller never holds a
//     seat and cannot move, chat, or affect Elo/timer/rematch/matchmaking.
//     Each poll refreshes the spectator's presence (drives the spectator
//     count the players see). Works for waiting/playing/finished rooms.
app.post(
  '/api/watchroom',
  wrap(async (req, res) => {
    const err =
      L.validateRoomCode(req.body.code) || L.validatePlayerToken(req.body.playerToken);
    if (err) return fail(res, 400, 'VALIDATION_ERROR', err);
    const { code, playerToken } = req.body;

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const row = await getRoom(client, code);
      if (!row) {
        await client.query('ROLLBACK');
        return fail(res, 404, 'ROOM_NOT_FOUND', `no room with code ${code}`);
      }
      // A room member polling here is a player, not a spectator — do not
      // count them as one (players use getroomstate).
      if (!seatOf(row, playerToken)) {
        await client.query(
          `INSERT INTO room_spectators (room_code, player_token, last_seen)
           VALUES ($1, $2, now())
           ON CONFLICT (room_code, player_token) DO UPDATE SET last_seen = now()`,
          [code, playerToken]
        );
      }
      // Watching counts as presence for the "Moun an liy" list (best
      // effort — a brand-new token may not have a profile row yet).
      await client.query('UPDATE players SET last_seen = now() WHERE player_token = $1', [playerToken]);
      const state = await roomState(req, row, client);
      await client.query('COMMIT');
      return res.json({ ...state, watching: true });
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }
  })
);

// ---------------------------------------------------------------------------
// Online players + challenges (Dec 8, 2026) — listonline is the heartbeat:
// it records the caller's presence and returns the players online, any
// pending challenge addressed to the caller, and the caller's own recent
// outgoing challenges (so the challenger learns accept/decline/expire).
// ---------------------------------------------------------------------------

app.post(
  '/api/listonline',
  wrap(async (req, res) => {
    const err = L.validateProfileFields(req.body);
    if (err) return fail(res, 400, 'VALIDATION_ERROR', err);
    const { playerToken, name, avatarPreset, avatarBlobKey } = req.body;

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await expireChallenges(client);
      await upsertPlayer(client, playerToken, name, avatarPreset, avatarBlobKey);
      const { rows: meRows } = await client.query(
        'SELECT public_id FROM players WHERE player_token = $1',
        [playerToken]
      );
      const publicId = meRows[0] ? meRows[0].public_id : null;
      const { rows: onlineRows } = await client.query(
        `SELECT p.public_id, p.name, p.avatar_preset, p.avatar_blob_key,
                p.rating, p.wins, p.losses,
                EXISTS (SELECT 1 FROM rooms r WHERE r.status = 'playing'
                         AND (r.host_token = p.player_token OR r.guest_token = p.player_token)) AS in_game
           FROM players p
          WHERE p.player_token <> $1
            AND p.last_seen > now() - ($2 || ' milliseconds')::interval
          ORDER BY p.rating DESC, p.name ASC LIMIT 50`,
        [playerToken, ONLINE_WINDOW_MS]
      );
      const { rows: inRows } = await client.query(
        `SELECT c.*, tp.name AS to_name
           FROM challenges c LEFT JOIN players tp ON tp.player_token = c.to_token
          WHERE c.to_token = $1 AND c.status = 'pending'
          ORDER BY c.created_at ASC LIMIT 1`,
        [playerToken]
      );
      const { rows: outRows } = await client.query(
        `SELECT c.*, tp.name AS to_name
           FROM challenges c LEFT JOIN players tp ON tp.player_token = c.to_token
          WHERE c.from_token = $1
            AND c.created_at > now() - ($2 || ' milliseconds')::interval
          ORDER BY c.created_at DESC LIMIT 5`,
        [playerToken, CHALLENGE_PRUNE_MS]
      );
      await client.query('COMMIT');
      return res.json({
        publicId,
        online: onlineRows.map((p) => ({
          publicId: p.public_id,
          name: p.name,
          avatarPreset: p.avatar_preset,
          avatarUrl: avatarUrl(req, p.avatar_blob_key),
          rating: p.rating,
          wins: p.wins,
          losses: p.losses,
          inGame: !!p.in_game,
        })),
        incoming: inRows[0] ? challengeJson(req, inRows[0]) : null,
        outgoing: outRows.map((c) => challengeJson(req, c)),
      });
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }
  })
);

// 15. sendchallenge — challenge a player from the online list (by public_id).
app.post(
  '/api/sendchallenge',
  wrap(async (req, res) => {
    const err =
      L.validatePlayerToken(req.body.playerToken) || L.validatePublicId(req.body.targetPublicId);
    if (err) return fail(res, 400, 'VALIDATION_ERROR', err);
    const { playerToken, targetPublicId } = req.body;

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await expireChallenges(client);
      const { rows: meRows } = await client.query(
        'SELECT * FROM players WHERE player_token = $1',
        [playerToken]
      );
      const me = meRows[0];
      if (!me) {
        await client.query('ROLLBACK');
        return fail(res, 404, 'PLAYER_NOT_FOUND', 'no player with this token');
      }
      const { rows: targetRows } = await client.query(
        'SELECT * FROM players WHERE public_id = $1',
        [targetPublicId]
      );
      const target = targetRows[0];
      if (!target) {
        await client.query('ROLLBACK');
        return fail(res, 404, 'TARGET_NOT_FOUND', 'no player with this id');
      }
      if (target.player_token === playerToken) {
        await client.query('ROLLBACK');
        return fail(res, 400, 'VALIDATION_ERROR', 'you cannot challenge yourself');
      }
      const lastSeen = target.last_seen ? new Date(target.last_seen).getTime() : 0;
      if (Date.now() - lastSeen > ONLINE_WINDOW_MS) {
        await client.query('ROLLBACK');
        return fail(res, 409, 'TARGET_OFFLINE', 'that player is no longer online');
      }
      const { rows: busyRows } = await client.query(
        `SELECT 1 FROM rooms WHERE status = 'playing'
          AND (host_token = $1 OR guest_token = $1) LIMIT 1`,
        [target.player_token]
      );
      if (busyRows[0]) {
        await client.query('ROLLBACK');
        return fail(res, 409, 'TARGET_BUSY', 'that player is in a game right now');
      }
      const { rows: clash } = await client.query(
        `SELECT 1 FROM challenges WHERE status = 'pending'
          AND (from_token = $1 OR to_token = $2) LIMIT 1`,
        [playerToken, target.player_token]
      );
      if (clash[0]) {
        await client.query('ROLLBACK');
        return fail(res, 409, 'CHALLENGE_EXISTS', 'a match request is already pending');
      }
      const id = 'ch_' + crypto.randomBytes(8).toString('hex');
      await client.query(
        `INSERT INTO challenges (id, from_token, to_token, from_name, from_avatar_preset, from_avatar_blob_key, from_rating)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [id, playerToken, target.player_token, me.name, me.avatar_preset ?? null, me.avatar_blob_key ?? null, me.rating]
      );
      const ch = await challengeRow(client, id);
      await client.query('COMMIT');
      return res.status(201).json(challengeJson(req, ch));
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }
  })
);

// 16. acceptchallenge — the challenged player accepts: a room is created
//     (challenger hosts/X, accepter is guest/O) and the game starts.
app.post(
  '/api/acceptchallenge',
  wrap(async (req, res) => {
    const err =
      L.validatePlayerToken(req.body.playerToken) || L.validateChallengeId(req.body.challengeId);
    if (err) return fail(res, 400, 'VALIDATION_ERROR', err);
    const { playerToken, challengeId } = req.body;

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await expireChallenges(client);
      const { rows } = await client.query(
        'SELECT * FROM challenges WHERE id = $1 FOR UPDATE',
        [challengeId]
      );
      const ch = rows[0];
      if (!ch) {
        await client.query('ROLLBACK');
        return fail(res, 404, 'CHALLENGE_NOT_FOUND', 'no such match request');
      }
      if (ch.to_token !== playerToken) {
        await client.query('ROLLBACK');
        return fail(res, 403, 'NOT_YOUR_CHALLENGE', 'this match request is not for you');
      }
      if (ch.status !== 'pending') {
        await client.query('ROLLBACK');
        return fail(res, 409, 'CHALLENGE_NOT_PENDING', `match request is ${ch.status}`);
      }
      const code = await insertChallengeRoom(client, ch.from_token, ch.to_token);
      await client.query(
        `UPDATE challenges SET status = 'accepted', room_code = $2, updated_at = now() WHERE id = $1`,
        [challengeId, code]
      );
      const row = await getRoom(client, code);
      await client.query('COMMIT');
      return res.json(await roomState(req, row, client));
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }
  })
);

// 17. declinechallenge — the challenged player declines; the challenger
//     learns it on their next listonline poll.
app.post(
  '/api/declinechallenge',
  wrap(async (req, res) => {
    const err =
      L.validatePlayerToken(req.body.playerToken) || L.validateChallengeId(req.body.challengeId);
    if (err) return fail(res, 400, 'VALIDATION_ERROR', err);
    const { playerToken, challengeId } = req.body;

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await expireChallenges(client);
      const { rows } = await client.query(
        'SELECT * FROM challenges WHERE id = $1 FOR UPDATE',
        [challengeId]
      );
      const ch = rows[0];
      if (!ch) {
        await client.query('ROLLBACK');
        return fail(res, 404, 'CHALLENGE_NOT_FOUND', 'no such match request');
      }
      if (ch.to_token !== playerToken) {
        await client.query('ROLLBACK');
        return fail(res, 403, 'NOT_YOUR_CHALLENGE', 'this match request is not for you');
      }
      if (ch.status !== 'pending') {
        await client.query('ROLLBACK');
        return fail(res, 409, 'CHALLENGE_NOT_PENDING', `match request is ${ch.status}`);
      }
      await client.query(
        `UPDATE challenges SET status = 'declined', updated_at = now() WHERE id = $1`,
        [challengeId]
      );
      await client.query('COMMIT');
      return res.json({ ok: true, challengeId, status: 'declined' });
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }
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
      return res.json(await roomState(req, fresh, client));
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }
  })
);

// ---------------------------------------------------------------------------
// 6. requestrematch — both agree => board resets, same X/O seats, and the
//    first move alternates: the seat that did NOT open the last game opens
//    the new one (host -> guest -> host ...), tracked by rooms.starter.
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
        // Both agreed: reset the board and alternate who moves first —
        // the seat that did NOT open the last game opens this one.
        // Seats stay fixed (host is X, guest is O); only the first move
        // alternates. Ratings were already updated when the game finished
        // — not again here.
        const nextStarter = room.starter === 'host' ? 'guest' : 'host';
        await client.query(
          `UPDATE rooms SET moves = '[]'::jsonb, turn = $2, starter = $2, status = 'playing',
             winner = NULL, win_line = NULL, rematch_host = FALSE, rematch_guest = FALSE,
             draw_host = FALSE, draw_guest = FALSE, draw = FALSE,
             updated_at = now() WHERE code = $1`,
          [code, nextStarter]
        );
      } else {
        await client.query(
          'UPDATE rooms SET rematch_host = $2, rematch_guest = $3, updated_at = now() WHERE code = $1',
          [code, rematchHost, rematchGuest]
        );
      }
      const fresh = await getRoom(client, code);
      await client.query('COMMIT');
      return res.json(await roomState(req, fresh, client));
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
      return res.json(await roomState(req, fresh, client));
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
      return res.json(await roomState(req, fresh, client));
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
      return res.json(await roomState(req, fresh, client));
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }
  })
);

// ---------------------------------------------------------------------------
// 6c. sendchat — in-match chat. Plain text (1–200 chars), stored raw in
//      chat_messages with the sender's seat and display-name snapshot.
//      Only while the game is playing; roomState carries the last 50
//      messages (oldest first) so both players see them when polling.
//      No HTML escaping server-side — the client escapes on render.
// ---------------------------------------------------------------------------

app.post(
  '/api/sendchat',
  wrap(async (req, res) => {
    const err =
      L.validateRoomCode(req.body.code) ||
      L.validatePlayerToken(req.body.playerToken) ||
      L.validateChatText(req.body.text);
    if (err) return fail(res, 400, 'VALIDATION_ERROR', err);
    const { code, playerToken, text } = req.body;

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const loaded = await loadMemberRoom(client, res, code, playerToken);
      if (!loaded) return;
      const { room, seat } = loaded;
      if (room.status !== 'playing') {
        await client.query('ROLLBACK');
        return fail(res, 409, 'GAME_NOT_PLAYING', 'chat is only available during a game');
      }
      const senderName = seat === 'host' ? room.host_name : room.guest_name;
      await client.query(
        'INSERT INTO chat_messages (room_code, seat, sender_name, text) VALUES ($1, $2, $3, $4)',
        [code, seat, senderName, text]
      );
      const fresh = await getRoom(client, code);
      const state = await roomState(req, fresh, client);
      await client.query('COMMIT');
      return res.json(state);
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
        return res.json({ ...(await roomState(req, fresh, client)), forfeited: true });
      }
      // Already finished: nothing to forfeit.
      const fresh = await getRoom(client, code);
      await client.query('COMMIT');
      return res.json({ ...(await roomState(req, fresh, client)), left: true });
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
    return res.json(profileJson(req, p));
  })
);

// ---------------------------------------------------------------------------
// 11. setpremiumtest — TEST-ONLY: flip premium=true so the owner can
//      preview premium features now. This performs NO payment and must be
//      replaced by Google Play Billing purchase verification at
//      publication. Do not ship a real unlock on this endpoint.
// ---------------------------------------------------------------------------

app.post(
  '/api/setpremiumtest',
  wrap(async (req, res) => {
    const err = L.validatePlayerToken(req.body.playerToken);
    if (err) return fail(res, 400, 'VALIDATION_ERROR', err);
    const { rows } = await pool.query(
      'UPDATE players SET premium = TRUE, updated_at = now() WHERE player_token = $1 RETURNING *',
      [req.body.playerToken]
    );
    const p = rows[0];
    if (!p) return fail(res, 404, 'PLAYER_NOT_FOUND', 'no player with this token');
    return res.json(profileJson(req, p));
  })
);

// ---------------------------------------------------------------------------
// 12. usehint — server-side hint accounting.
//      Free players: 3 hints per UTC day; the count resets when hintsDay
//      is not today. Premium players: unlimited (remaining = -1, the
//      count is not incremented). Exhausted free allowance is rejected
//      with 409 HINTS_EXHAUSTED and { allowed: false, remaining: 0 }.
// ---------------------------------------------------------------------------

app.post(
  '/api/usehint',
  wrap(async (req, res) => {
    const err = L.validatePlayerToken(req.body.playerToken);
    if (err) return fail(res, 400, 'VALIDATION_ERROR', err);

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const { rows } = await client.query(
        'SELECT premium, hints_used, hints_day FROM players WHERE player_token = $1 FOR UPDATE',
        [req.body.playerToken]
      );
      const p = rows[0];
      if (!p) {
        await client.query('ROLLBACK');
        return fail(res, 404, 'PLAYER_NOT_FOUND', 'no player with this token');
      }
      const result = L.applyHintUse(
        { premium: p.premium, hintsUsed: p.hints_used, hintsDay: p.hints_day },
        L.utcDateString()
      );
      await client.query(
        'UPDATE players SET hints_used = $2, hints_day = $3, updated_at = now() WHERE player_token = $1',
        [req.body.playerToken, result.hintsUsed, result.hintsDay]
      );
      await client.query('COMMIT');
      if (!result.allowed) {
        return res.status(409).json({
          allowed: false,
          remaining: 0,
          premium: p.premium,
          error: {
            code: 'HINTS_EXHAUSTED',
            message: 'daily free hints used up — come back tomorrow, or go Premium for unlimited hints',
          },
        });
      }
      return res.json({ allowed: true, remaining: result.remaining, premium: p.premium });
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }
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
