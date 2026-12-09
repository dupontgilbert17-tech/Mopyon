'use strict';

/**
 * End-to-end test against a running server + Postgres.
 *
 * Usage:
 *   DATABASE_URL=postgres://mopyon:mopyon@localhost:5432/mopyon npm run migrate
 *   DATABASE_URL=postgres://mopyon:mopyon@localhost:5432/mopyon PORT=3000 npm start &
 *   BASE_URL=http://localhost:3000 node test/e2e.js
 *
 * Exits non-zero on the first failed check. Safe to re-run: it uses fresh
 * random player tokens every time.
 */

const BASE = (process.env.BASE_URL || 'http://localhost:3000').replace(/\/$/, '');

let passed = 0;
function check(name, cond, extra = '') {
  if (!cond) {
    console.error(`FAIL: ${name} ${extra}`);
    process.exit(1);
  }
  passed++;
  console.log(`ok: ${name}`);
}

async function post(action, body) {
  const res = await fetch(`${BASE}/api/${action}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const json = await res.json().catch(() => ({}));
  return { status: res.status, json };
}

function token() {
  return 't_' + Math.random().toString(36).slice(2) + Date.now().toString(36);
}

async function main() {
  const health = await fetch(`${BASE}/health`);
  check('health endpoint', health.ok);

  const alice = token();
  const bob = token();

  // 1. createroom — Alice hosts (X), waiting.
  let r = await post('createroom', { playerToken: alice, name: 'Alice' });
  check('createroom 201', r.status === 201, JSON.stringify(r.json));
  check('createroom returns a 4–8 char code', /^[A-Z0-9]{4,8}$/.test(r.json.code));
  check('createroom host is X / moves first', r.json.status === 'waiting' && r.json.turn === 'host');
  const code = r.json.code;

  // Validation: short token rejected.
  r = await post('createroom', { playerToken: 'short', name: 'X' });
  check('createroom rejects short playerToken (400)', r.status === 400 && r.json.error.code === 'VALIDATION_ERROR');

  // 2. joinroom — Bob joins as guest (O), game starts.
  r = await post('joinroom', { playerToken: bob, name: 'Bob', code });
  check('joinroom 200, playing', r.status === 200 && r.json.status === 'playing');
  check('joinroom guest seated', r.json.guest && r.json.guest.name === 'Bob');

  // Joining a started room fails.
  r = await post('joinroom', { playerToken: token(), name: 'Carol', code });
  check('joinroom on started room -> 409', r.status === 409);

  // Joining a bogus code fails.
  r = await post('joinroom', { playerToken: token(), name: 'Carol', code: 'ZZZZ99' });
  check('joinroom on unknown code -> 404', r.status === 404);

  // Non-member cannot poll the room.
  r = await post('getroomstate', { code, playerToken: token() });
  check('getroomstate by non-member -> 403', r.status === 403);

  // 5. makemove — out-of-turn rejected with NOT_YOUR_TURN.
  r = await post('makemove', { code, playerToken: bob, x: 0, y: 0 });
  check('makemove out of turn -> NOT_YOUR_TURN', r.status === 409 && r.json.error.code === 'NOT_YOUR_TURN');

  // Host moves first; duplicate cell rejected with NOT_YOUR_TURN.
  r = await post('makemove', { code, playerToken: alice, x: 0, y: 0 });
  check('host first move ok', r.status === 200 && r.json.moves.length === 1 && r.json.turn === 'guest');
  r = await post('makemove', { code, playerToken: bob, x: 0, y: 0 });
  check('duplicate cell -> NOT_YOUR_TURN', r.status === 409 && r.json.error.code === 'NOT_YOUR_TURN');

  // Coordinate out of range rejected.
  r = await post('makemove', { code, playerToken: bob, x: 100001, y: 0 });
  check('makemove x=100001 -> 400', r.status === 400);

  // Play out a win for Alice (host, X): row y=0, x=0..4; Bob plays elsewhere.
  const bobMoves = [[0, 1], [1, 1], [2, 1], [3, 1]];
  for (let i = 1; i <= 4; i++) {
    r = await post('makemove', { code, playerToken: bob, x: bobMoves[i - 1][0], y: bobMoves[i - 1][1] });
    check(`bob move ${i} ok`, r.status === 200, JSON.stringify(r.json));
    r = await post('makemove', { code, playerToken: alice, x: i, y: 0 });
    check(`alice move ${i} ok`, r.status === 200, JSON.stringify(r.json));
  }
  check('game finished, host wins', r.json.status === 'finished' && r.json.winner === 'host');
  check('winLine has 5 cells', Array.isArray(r.json.winLine) && r.json.winLine.length === 5);
  check('winLine is the row y=0 x=0..4', r.json.winLine.every((c) => c.y === 0) && r.json.winLine[0].x === 0);

  // No more moves after the game ends.
  r = await post('makemove', { code, playerToken: bob, x: 9, y: 9 });
  check('makemove after finish -> 409', r.status === 409);

  // Elo: Alice 1016, Bob 984 (both started at 1000).
  r = await post('getprofile', { playerToken: alice });
  check('alice rating 1016 after win', r.json.rating === 1016, JSON.stringify(r.json));
  check('alice wins=1', r.json.wins === 1 && r.json.losses === 0);
  r = await post('getprofile', { playerToken: bob });
  check('bob rating 984 after loss', r.json.rating === 984, JSON.stringify(r.json));
  check('bob losses=1', r.json.losses === 1 && r.json.wins === 0);

  // 8. getleaderboard — Alice above Bob.
  r = await post('getleaderboard', { playerToken: alice, limit: 10 });
  check('leaderboard returns rows', r.status === 200 && r.json.leaderboard.length >= 2);
  check('leaderboard sorted desc by rating', r.json.leaderboard[0].rating >= r.json.leaderboard[1].rating);
  check('leaderboard "you" rank 1 for alice', r.json.you && r.json.you.rank === 1 && r.json.you.rating === 1016);

  // 6. requestrematch — one vote only: still finished; both votes: board resets.
  r = await post('requestrematch', { code, playerToken: alice });
  check('first rematch vote recorded', r.status === 200 && r.json.rematchHost === true && r.json.status === 'finished');
  r = await post('requestrematch', { code, playerToken: bob });
  check('second vote resets board, playing again', r.status === 200 && r.json.status === 'playing' && r.json.moves.length === 0);
  check('first rematch alternates: guest moves first', r.json.turn === 'guest' && r.json.winner === null);
  // The guest (O) really opens the new game: the host may not move first.
  r = await post('makemove', { code, playerToken: alice, x: 9, y: 9 });
  check('after first rematch host moving first -> NOT_YOUR_TURN', r.status === 409 && r.json.error.code === 'NOT_YOUR_TURN');
  r = await post('makemove', { code, playerToken: bob, x: 0, y: 0 });
  check('after first rematch guest first move ok', r.status === 200 && r.json.moves.length === 1 && r.json.turn === 'host');

  // 6b. Draw offers — offer, decline, re-offer, accept => game ends drawn, no Elo change.
  r = await post('offerdraw', { code, playerToken: alice });
  check('offerdraw by alice ok', r.status === 200 && r.json.drawHost === true && r.json.drawOfferBy === 'host' && r.json.status === 'playing', JSON.stringify(r.json));
  r = await post('offerdraw', { code, playerToken: alice });
  check('re-offering is idempotent', r.status === 200 && r.json.drawHost === true);
  r = await post('acceptdraw', { code, playerToken: alice });
  check('cannot accept your own offer -> 409', r.status === 409 && r.json.error.code === 'DRAW_NOT_OFFERED');
  r = await post('declinedraw', { code, playerToken: bob });
  check('decline clears the offer', r.status === 200 && r.json.drawHost === false && r.json.drawOfferBy === null);
  r = await post('acceptdraw', { code, playerToken: bob });
  check('accept with no offer -> 409', r.status === 409 && r.json.error.code === 'DRAW_NOT_OFFERED');
  r = await post('offerdraw', { code, playerToken: bob });
  check('offerdraw by bob ok', r.status === 200 && r.json.drawGuest === true && r.json.drawOfferBy === 'guest');
  r = await post('acceptdraw', { code, playerToken: alice });
  check('accept ends the game drawn', r.status === 200 && r.json.status === 'finished' && r.json.draw === true && r.json.winner === null, JSON.stringify(r.json));
  r = await post('makemove', { code, playerToken: alice, x: 9, y: 9 });
  check('makemove after draw -> 409', r.status === 409);
  r = await post('offerdraw', { code, playerToken: alice });
  check('offerdraw after finish -> 409', r.status === 409 && r.json.error.code === 'GAME_NOT_PLAYING');
  r = await post('getprofile', { playerToken: alice });
  check('draw changes no rating (alice still 1016)', r.json.rating === 1016, JSON.stringify(r.json));
  r = await post('getprofile', { playerToken: bob });
  check('draw changes no rating (bob still 984)', r.json.rating === 984, JSON.stringify(r.json));
  // Reset via rematch so the leaveroom test below still has a live game.
  r = await post('requestrematch', { code, playerToken: alice });
  check('rematch vote after draw recorded', r.status === 200 && r.json.status === 'finished');
  r = await post('requestrematch', { code, playerToken: bob });
  check('rematch after draw resets board', r.status === 200 && r.json.status === 'playing' && r.json.draw === false && r.json.moves.length === 0);
  check('draw-then-rematch also alternates: second rematch flips back to host first', r.json.turn === 'host');

  // 7. leaveroom during the rematch game = forfeit (Bob leaves, Alice wins again).
  r = await post('makemove', { code, playerToken: alice, x: 5, y: 5 });
  check('rematch game first move ok', r.status === 200);
  r = await post('leaveroom', { code, playerToken: bob });
  check('leaveroom forfeits, host wins', r.status === 200 && r.json.status === 'finished' && r.json.winner === 'host');
  r = await post('getprofile', { playerToken: alice });
  check('alice rating 1031 after second win (1016 -> ~1031)', r.json.rating === 1031, JSON.stringify(r.json));
  check('alice wins=2', r.json.wins === 2);

  // Leaving a waiting room just deletes it.
  const solo = token();
  r = await post('createroom', { playerToken: solo, name: 'Solo' });
  const soloCode2 = r.json.code;
  r = await post('leaveroom', { code: soloCode2, playerToken: solo });
  check('leaving a waiting room succeeds', r.status === 200 && r.json.left === true);
  r = await post('getroomstate', { code: soloCode2, playerToken: solo });
  check('abandoned waiting room is gone', r.status === 404);

  // 3. findmatch — creates a room when nobody waits, then matches a second player.
  const carol = token();
  const dave = token();
  r = await post('findmatch', { playerToken: carol, name: 'Carol' });
  check('findmatch creates waiting room when empty', r.status === 200 && r.json.status === 'waiting' && r.json.matched === false);
  const fmCode = r.json.code;
  r = await post('findmatch', { playerToken: dave, name: 'Dave' });
  check('findmatch joins the waiting room', r.status === 200 && r.json.status === 'playing' && r.json.code === fmCode && r.json.matched === true);

  // 10. uploadavatar + GET /api/avatar/:key + getprofile restores it.
  const fakeJpeg = Buffer.from('a'.repeat(200)).toString('base64'); // not a real image, but valid base64 of the right size
  r = await post('uploadavatar', { playerToken: alice, dataBase64: fakeJpeg, mimeType: 'image/jpeg' });
  check('uploadavatar 201 with key+url', r.status === 201 && r.json.avatarBlobKey && r.json.avatarUrl, JSON.stringify(r.json));
  const avRes = await fetch(`${BASE}${new URL(r.json.avatarUrl).pathname}`);
  check('avatar serves bytes with image mime', avRes.ok && (avRes.headers.get('content-type') || '').includes('image/jpeg'));
  r = await post('getprofile', { playerToken: alice });
  check('getprofile returns avatarUrl after upload', r.json.avatarBlobKey && r.json.avatarUrl);

  // uploadavatar validation: too-short base64 rejected.
  r = await post('uploadavatar', { playerToken: alice, dataBase64: 'aaaa', mimeType: 'image/jpeg' });
  check('uploadavatar rejects short base64', r.status === 400);

  // getprofile for an unknown token -> 404.
  r = await post('getprofile', { playerToken: token() });
  check('getprofile unknown token -> 404', r.status === 404);

  // 6c. sendchat — in-match chat on a fresh room.
  const eve = token();
  const frank = token();
  r = await post('createroom', { playerToken: eve, name: 'Eve' });
  check('chat room created', r.status === 201 && r.json.status === 'waiting');
  const chatCode = r.json.code;
  check('new room has empty chat', Array.isArray(r.json.chat) && r.json.chat.length === 0, JSON.stringify(r.json));

  // Chat is only available while the game is playing.
  r = await post('sendchat', { code: chatCode, playerToken: eve, text: 'hello?' });
  check('sendchat in waiting room -> 409', r.status === 409 && r.json.error.code === 'GAME_NOT_PLAYING', JSON.stringify(r.json));

  r = await post('joinroom', { playerToken: frank, name: 'Frank', code: chatCode });
  check('chat room joined, playing', r.status === 200 && r.json.status === 'playing');

  r = await post('sendchat', { code: chatCode, playerToken: eve, text: 'Bonjou Frank!' });
  check('host sendchat ok, returns roomState with chat', r.status === 200 && Array.isArray(r.json.chat) && r.json.chat.length === 1, JSON.stringify(r.json));
  check('host message has seat+name+text', r.json.chat[0].seat === 'host' && r.json.chat[0].name === 'Eve' && r.json.chat[0].text === 'Bonjou Frank!' && r.json.chat[0].createdAt, JSON.stringify(r.json.chat));

  r = await post('getroomstate', { code: chatCode, playerToken: frank });
  check('guest sees host message when polling', r.status === 200 && r.json.chat.length === 1 && r.json.chat[0].seat === 'host' && r.json.chat[0].name === 'Eve' && r.json.chat[0].text === 'Bonjou Frank!', JSON.stringify(r.json.chat));

  r = await post('sendchat', { code: chatCode, playerToken: frank, text: 'Salut Eve!' });
  check('guest sendchat ok', r.status === 200 && r.json.chat.length === 2, JSON.stringify(r.json));
  check('guest message is second, oldest first', r.json.chat[1].seat === 'guest' && r.json.chat[1].name === 'Frank' && r.json.chat[1].text === 'Salut Eve!' && r.json.chat[0].text === 'Bonjou Frank!', JSON.stringify(r.json.chat));

  // Raw HTML is stored and returned verbatim (escaping is the client's job).
  const xss = '<script>alert(1)</script>';
  r = await post('sendchat', { code: chatCode, playerToken: eve, text: xss });
  check('script message stored verbatim', r.status === 200 && r.json.chat.length === 3 && r.json.chat[2].text === xss, JSON.stringify(r.json.chat));

  // Validation + membership + room errors.
  r = await post('sendchat', { code: chatCode, playerToken: eve, text: '' });
  check('sendchat empty text -> 400', r.status === 400 && r.json.error.code === 'VALIDATION_ERROR', JSON.stringify(r.json));
  r = await post('sendchat', { code: chatCode, playerToken: eve, text: '   ' });
  check('sendchat whitespace-only text -> 400', r.status === 400 && r.json.error.code === 'VALIDATION_ERROR', JSON.stringify(r.json));
  r = await post('sendchat', { code: chatCode, playerToken: eve, text: 'x'.repeat(201) });
  check('sendchat 201-char text -> 400', r.status === 400 && r.json.error.code === 'VALIDATION_ERROR', JSON.stringify(r.json));
  r = await post('sendchat', { code: chatCode, playerToken: token(), text: 'hi' });
  check('sendchat by non-member -> 403', r.status === 403 && r.json.error.code === 'NOT_IN_ROOM', JSON.stringify(r.json));
  r = await post('sendchat', { code: 'ZZZZ99', playerToken: eve, text: 'hi' });
  check('sendchat in nonexistent room -> 404', r.status === 404 && r.json.error.code === 'ROOM_NOT_FOUND', JSON.stringify(r.json));

  // Chat ends when the game ends (guest forfeits, then chat is closed).
  r = await post('leaveroom', { code: chatCode, playerToken: frank });
  check('chat room forfeited', r.status === 200 && r.json.status === 'finished');
  r = await post('sendchat', { code: chatCode, playerToken: eve, text: 'gg' });
  check('sendchat after finish -> 409', r.status === 409 && r.json.error.code === 'GAME_NOT_PLAYING', JSON.stringify(r.json));

  // 11/12. Premium + hints (Mòpyon Premium pack).
  const grace = token();
  const todayUtc = new Date().toISOString().slice(0, 10);

  // New player defaults: premium=false, no hints used yet, no hint day.
  r = await post('createroom', { playerToken: grace, name: 'Grace' });
  check('premium room created', r.status === 201);
  check(
    'roomState host embeds premium fields',
    r.json.host && r.json.host.premium === false && r.json.host.hintsUsed === 0 && r.json.host.hintsDay === null,
    JSON.stringify(r.json.host)
  );
  r = await post('getprofile', { playerToken: grace });
  check(
    'new profile premium=false, hintsUsed=0, hintsDay=null',
    r.status === 200 && r.json.premium === false && r.json.hintsUsed === 0 && r.json.hintsDay === null,
    JSON.stringify(r.json)
  );

  // Free user: 3 hints allowed (remaining counts down 2, 1, 0), 4th rejected.
  for (let i = 1; i <= 3; i++) {
    r = await post('usehint', { playerToken: grace });
    check(
      `free hint ${i} allowed, remaining ${3 - i}`,
      r.status === 200 && r.json.allowed === true && r.json.remaining === 3 - i && r.json.premium === false,
      JSON.stringify(r.json)
    );
  }
  r = await post('usehint', { playerToken: grace });
  check(
    '4th free hint -> 409 HINTS_EXHAUSTED',
    r.status === 409 && r.json.error.code === 'HINTS_EXHAUSTED' && r.json.allowed === false && r.json.remaining === 0,
    JSON.stringify(r.json)
  );
  r = await post('getprofile', { playerToken: grace });
  check(
    'hintsUsed=3 persisted, hintsDay is today (UTC)',
    r.json.hintsUsed === 3 && r.json.hintsDay === todayUtc,
    JSON.stringify(r.json)
  );

  // Next-day reset: move the stored day back one day directly in the DB.
  // (Production date logic is untouched — only the stored row changes.)
  if (process.env.DATABASE_URL) {
    const { Pool } = require('pg');
    const db = new Pool({
      connectionString: process.env.DATABASE_URL,
      ssl: /localhost|127\.0\.0\.1/.test(process.env.DATABASE_URL)
        ? false
        : { rejectUnauthorized: false },
    });
    const yesterday = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
    await db.query('UPDATE players SET hints_day = $2 WHERE player_token = $1', [grace, yesterday]);
    await db.end();
    r = await post('usehint', { playerToken: grace });
    check(
      'hint allowed again after day rollover',
      r.status === 200 && r.json.allowed === true && r.json.remaining === 2,
      JSON.stringify(r.json)
    );
    r = await post('getprofile', { playerToken: grace });
    check('hintsUsed reset to 1 on the new day', r.json.hintsUsed === 1, JSON.stringify(r.json));
  } else {
    console.log('SKIP: next-day reset check needs DATABASE_URL');
  }

  // setpremiumtest flips premium and it persists across a fresh getprofile.
  r = await post('setpremiumtest', { playerToken: grace });
  check('setpremiumtest flips premium', r.status === 200 && r.json.premium === true, JSON.stringify(r.json));
  r = await post('getprofile', { playerToken: grace });
  check('premium survives re-login (fresh getprofile)', r.json.premium === true, JSON.stringify(r.json));

  // Premium: 5 hints all allowed, remaining -1, count does not increment.
  for (let i = 1; i <= 5; i++) {
    r = await post('usehint', { playerToken: grace });
    check(
      `premium hint ${i} allowed, unlimited`,
      r.status === 200 && r.json.allowed === true && r.json.remaining === -1 && r.json.premium === true,
      JSON.stringify(r.json)
    );
  }
  r = await post('getprofile', { playerToken: grace });
  check('premium hint count does not increment', r.json.hintsUsed === 1, JSON.stringify(r.json));

  // Unknown token rejected by both new actions.
  r = await post('usehint', { playerToken: token() });
  check('usehint unknown token -> 404', r.status === 404 && r.json.error.code === 'PLAYER_NOT_FOUND');
  r = await post('setpremiumtest', { playerToken: token() });
  check('setpremiumtest unknown token -> 404', r.status === 404 && r.json.error.code === 'PLAYER_NOT_FOUND');

  // Validation: short token rejected.
  r = await post('usehint', { playerToken: 'short' });
  check('usehint short token -> 400', r.status === 400 && r.json.error.code === 'VALIDATION_ERROR');
  r = await post('setpremiumtest', { playerToken: 'short' });
  check('setpremiumtest short token -> 400', r.status === 400 && r.json.error.code === 'VALIDATION_ERROR');

  // 13. Spectators (Dec 8, 2026) — public by default, private by choice.
  const specHost = token();
  const specGuest = token();
  const specWatcher = token();
  r = await post('createroom', { playerToken: specHost, name: 'Carol' });
  check('spectator: public createroom isPrivate false', r.status === 201 && r.json.isPrivate === false && r.json.spectatorCount === 0, JSON.stringify(r.json));
  const pubCode = r.json.code;
  r = await post('listlive', { playerToken: specGuest });
  check('spectator: waiting room not in live list', r.status === 200 && !r.json.rooms.some((x) => x.code === pubCode), JSON.stringify(r.json));
  r = await post('joinroom', { playerToken: specGuest, name: 'Dave', code: pubCode });
  check('spectator: joinroom starts the game', r.status === 200 && r.json.status === 'playing');
  r = await post('listlive', { playerToken: specWatcher });
  check('spectator: public playing room listed with names', r.status === 200 && r.json.rooms.some((x) => x.code === pubCode && x.host.name === 'Carol' && x.guest.name === 'Dave'), JSON.stringify(r.json));
  r = await post('watchroom', { code: pubCode, playerToken: specWatcher });
  check('spectator: watchroom returns the room state', r.status === 200 && r.json.watching === true && r.json.moves.length === 0, JSON.stringify(r.json));
  r = await post('makemove', { code: pubCode, playerToken: specHost, x: 0, y: 0 });
  check('spectator: host moves', r.status === 200);
  r = await post('watchroom', { code: pubCode, playerToken: specWatcher });
  check('spectator: sees the move live', r.status === 200 && r.json.moves.length === 1 && r.json.moves[0].x === 0, JSON.stringify(r.json));
  r = await post('getroomstate', { code: pubCode, playerToken: specHost });
  check('spectator: players see spectatorCount 1', r.status === 200 && r.json.spectatorCount === 1, JSON.stringify(r.json));
  r = await post('makemove', { code: pubCode, playerToken: specWatcher, x: 5, y: 5 });
  check('spectator: move attempt rejected (403 NOT_IN_ROOM)', r.status === 403 && r.json.error.code === 'NOT_IN_ROOM', JSON.stringify(r.json));
  r = await post('sendchat', { code: pubCode, playerToken: specWatcher, text: 'hi' });
  check('spectator: chat attempt rejected (403)', r.status === 403, JSON.stringify(r.json));
  r = await post('createroom', { playerToken: specWatcher, name: 'Eve', isPrivate: true });
  check('spectator: private createroom isPrivate true', r.status === 201 && r.json.isPrivate === true, JSON.stringify(r.json));
  const privCode = r.json.code;
  r = await post('findmatch', { playerToken: token(), name: 'Frank' });
  check('spectator: findmatch never matches a private room', r.status === 200 && r.json.code !== privCode, JSON.stringify(r.json));
  r = await post('listlive', { playerToken: specHost });
  check('spectator: private room not in live list', r.status === 200 && !r.json.rooms.some((x) => x.code === privCode), JSON.stringify(r.json));
  r = await post('watchroom', { code: privCode, playerToken: specHost });
  check('spectator: private room watchable by code', r.status === 200 && r.json.watching === true && r.json.isPrivate === true, JSON.stringify(r.json));
  r = await post('watchroom', { code: 'ZZZZ99', playerToken: specHost });
  check('spectator: watchroom unknown code -> 404', r.status === 404, JSON.stringify(r.json));

  // 14. Online players + challenges (Dec 8, 2026).
  const chalA = token();
  const chalB = token();
  r = await post('listonline', { playerToken: chalA, name: 'Grace' });
  check('challenge: listonline assigns a publicId', r.status === 200 && typeof r.json.publicId === 'string' && r.json.publicId.length >= 8, JSON.stringify(r.json));
  const chalAPub = r.json.publicId;
  r = await post('listonline', { playerToken: chalB, name: 'Heidi' });
  const chalBPub = r.json.publicId;
  check('challenge: publicIds differ', chalAPub !== chalBPub);
  r = await post('listonline', { playerToken: chalA, name: 'Grace' });
  check('challenge: online list shows the other player', r.status === 200 && r.json.online.some((p) => p.publicId === chalBPub && p.name === 'Heidi' && p.inGame === false), JSON.stringify(r.json));
  check('challenge: online list never exposes tokens', !JSON.stringify(r.json).includes(chalB) && !JSON.stringify(r.json).includes(chalA), JSON.stringify(r.json));
  r = await post('sendchallenge', { playerToken: chalA, targetPublicId: chalBPub });
  check('challenge: sendchallenge 201 pending', r.status === 201 && r.json.status === 'pending' && r.json.challengeId && r.json.toName === 'Heidi', JSON.stringify(r.json));
  const chId = r.json.challengeId;
  r = await post('sendchallenge', { playerToken: chalA, targetPublicId: chalBPub });
  check('challenge: duplicate pending -> 409 CHALLENGE_EXISTS', r.status === 409 && r.json.error.code === 'CHALLENGE_EXISTS', JSON.stringify(r.json));
  r = await post('listonline', { playerToken: chalB, name: 'Heidi' });
  check('challenge: target sees the incoming request', r.status === 200 && r.json.incoming && r.json.incoming.challengeId === chId && r.json.incoming.fromName === 'Grace', JSON.stringify(r.json));
  r = await post('acceptchallenge', { playerToken: chalA, challengeId: chId });
  check('challenge: accept by non-target -> 403', r.status === 403 && r.json.error.code === 'NOT_YOUR_CHALLENGE', JSON.stringify(r.json));
  r = await post('acceptchallenge', { playerToken: chalB, challengeId: chId });
  check('challenge: accept creates a playing room (challenger X, accepter O)', r.status === 200 && r.json.status === 'playing' && r.json.host.name === 'Grace' && r.json.guest.name === 'Heidi', JSON.stringify(r.json));
  const chRoom = r.json.code;
  r = await post('listonline', { playerToken: chalA, name: 'Grace' });
  check('challenge: challenger learns accept + room code on next poll', r.status === 200 && r.json.outgoing.some((c) => c.challengeId === chId && c.status === 'accepted' && c.roomCode === chRoom), JSON.stringify(r.json));
  const chalC = token();
  const chalD = token();
  r = await post('listonline', { playerToken: chalC, name: 'Ivan' });
  const chalCPub = r.json.publicId;
  r = await post('listonline', { playerToken: chalD, name: 'Judy' });
  const chalDPub = r.json.publicId;
  r = await post('sendchallenge', { playerToken: chalC, targetPublicId: chalDPub });
  const ch2 = r.json.challengeId;
  check('challenge: second request 201', r.status === 201 && r.json.status === 'pending', JSON.stringify(r.json));
  r = await post('declinechallenge', { playerToken: chalD, challengeId: ch2 });
  check('challenge: decline ok', r.status === 200 && r.json.status === 'declined', JSON.stringify(r.json));
  r = await post('listonline', { playerToken: chalC, name: 'Ivan' });
  check('challenge: challenger learns decline on next poll', r.status === 200 && r.json.outgoing.some((c) => c.challengeId === ch2 && c.status === 'declined'), JSON.stringify(r.json));
  r = await post('sendchallenge', { playerToken: chalC, targetPublicId: chalCPub });
  check('challenge: self-challenge -> 400', r.status === 400 && r.json.error.code === 'VALIDATION_ERROR', JSON.stringify(r.json));
  r = await post('sendchallenge', { playerToken: chalC, targetPublicId: 'nope1234' });
  check('challenge: unknown target -> 404 TARGET_NOT_FOUND', r.status === 404 && r.json.error.code === 'TARGET_NOT_FOUND', JSON.stringify(r.json));
  r = await post('sendchallenge', { playerToken: chalC, targetPublicId: chalBPub });
  check('challenge: busy target -> 409 TARGET_BUSY', r.status === 409 && r.json.error.code === 'TARGET_BUSY', JSON.stringify(r.json));
  if (process.env.DATABASE_URL) {
    const { Pool } = require('pg');
    const db = new Pool({ connectionString: process.env.DATABASE_URL });
    const chalE = token();
    await post('listonline', { playerToken: chalE, name: 'Kim' });
    r = await post('listonline', { playerToken: chalE, name: 'Kim' });
    const chalEPub = r.json.publicId;
    await db.query("UPDATE players SET last_seen = now() - interval '10 minutes' WHERE player_token = $1", [chalE]);
    r = await post('listonline', { playerToken: chalC, name: 'Ivan' });
    check('challenge: stale player disappears from the online list', r.status === 200 && !r.json.online.some((p) => p.publicId === chalEPub), JSON.stringify(r.json));
    r = await post('sendchallenge', { playerToken: chalC, targetPublicId: chalEPub });
    check('challenge: offline target -> 409 TARGET_OFFLINE', r.status === 409 && r.json.error.code === 'TARGET_OFFLINE', JSON.stringify(r.json));
    const chalF = token();
    const chalG = token();
    await post('listonline', { playerToken: chalF, name: 'Leo' });
    r = await post('listonline', { playerToken: chalG, name: 'Mia' });
    const chalGPub = r.json.publicId;
    r = await post('sendchallenge', { playerToken: chalF, targetPublicId: chalGPub });
    const ch3 = r.json.challengeId;
    check('challenge: third request 201', r.status === 201, JSON.stringify(r.json));
    await db.query("UPDATE challenges SET created_at = now() - interval '2 minutes' WHERE id = $1", [ch3]);
    r = await post('listonline', { playerToken: chalF, name: 'Leo' });
    check('challenge: unanswered request expires on next poll', r.status === 200 && r.json.outgoing.some((c) => c.challengeId === ch3 && c.status === 'expired'), JSON.stringify(r.json));
    r = await post('acceptchallenge', { playerToken: chalG, challengeId: ch3 });
    check('challenge: accept after expiry -> 409', r.status === 409 && r.json.error.code === 'CHALLENGE_NOT_PENDING', JSON.stringify(r.json));
    await db.end();
  } else {
    console.log('SKIP: offline/expiry checks need DATABASE_URL');
  }

  console.log(`\nE2E: all ${passed} checks passed.`);
}

main().catch((err) => {
  console.error('E2E crashed:', err);
  process.exit(1);
});
