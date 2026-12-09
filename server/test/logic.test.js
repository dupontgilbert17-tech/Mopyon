'use strict';

/**
 * Unit tests for the pure game logic (src/logic.js).
 * No database needed:  node --test test/logic.test.js
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const L = require('../src/logic');

// --- Elo -------------------------------------------------------------------

test('Elo: two 1000-rated players exchange exactly +16 / -16 (spec)', () => {
  const r = L.applyElo(1000, 1000);
  assert.equal(r.winnerRating, 1016);
  assert.equal(r.loserRating, 984);
});

test('Elo: upset win gains more than a favourite win', () => {
  const upset = L.applyElo(1000, 1400); // 1000-rated beats 1400-rated
  const favourite = L.applyElo(1400, 1000); // 1400-rated beats 1000-rated
  assert.ok(upset.winnerRating - 1000 > favourite.winnerRating - 1400);
  assert.equal(upset.winnerRating + upset.loserRating, 2400); // zero-sum (up to rounding)
});

test('Elo: K=32 bounds the swing', () => {
  const r = L.applyElo(1000, 2000);
  assert.ok(r.winnerRating - 1000 <= 32);
  assert.ok(r.winnerRating - 1000 >= 1);
});

// --- Win detection ----------------------------------------------------------

function movesFrom(cells, player = 'host') {
  return cells.map(([x, y]) => ({ x, y, player }));
}

test('win: horizontal five', () => {
  const moves = movesFrom([[0, 0], [1, 0], [2, 0], [3, 0], [4, 0]]);
  const line = L.checkWin(moves, 4, 0, 'host');
  assert.deepEqual(line, [
    { x: 0, y: 0 }, { x: 1, y: 0 }, { x: 2, y: 0 }, { x: 3, y: 0 }, { x: 4, y: 0 },
  ]);
});

test('win: vertical five with negative coordinates (infinite board)', () => {
  const moves = movesFrom([[-50, -100], [-50, -99], [-50, -98], [-50, -97], [-50, -96]]);
  const line = L.checkWin(moves, -50, -96, 'host');
  assert.equal(line.length, 5);
  assert.deepEqual(line[0], { x: -50, y: -100 });
});

test('win: diagonal \\ five', () => {
  const moves = movesFrom([[3, 3], [4, 4], [5, 5], [6, 6], [7, 7]]);
  assert.equal(L.checkWin(moves, 5, 5, 'host').length, 5);
});

test('win: diagonal / five', () => {
  const moves = movesFrom([[0, 4], [1, 3], [2, 2], [3, 1], [4, 0]]);
  assert.equal(L.checkWin(moves, 2, 2, 'host').length, 5);
});

test('win: four in a row is not a win', () => {
  const moves = movesFrom([[0, 0], [1, 0], [2, 0], [3, 0]]);
  assert.equal(L.checkWin(moves, 3, 0, 'host'), null);
});

test('win: opponent stones do not count, and a gap breaks the run', () => {
  const moves = [
    { x: 0, y: 0, player: 'host' },
    { x: 1, y: 0, player: 'guest' }, // blocks the line
    { x: 2, y: 0, player: 'host' },
    { x: 3, y: 0, player: 'host' },
    { x: 4, y: 0, player: 'host' },
    { x: 5, y: 0, player: 'host' },
  ];
  assert.equal(L.checkWin(moves, 5, 0, 'host'), null);
});

test('win: six in a row still returns exactly 5 cells including the last move', () => {
  const moves = movesFrom([[0, 0], [1, 0], [2, 0], [3, 0], [4, 0], [5, 0]]);
  const line = L.checkWin(moves, 5, 0, 'host');
  assert.equal(line.length, 5);
  assert.deepEqual(line[4], { x: 5, y: 0 });
});

test('win: win in the middle of a longer run includes the placed stone', () => {
  const moves = movesFrom([[0, 0], [1, 0], [2, 0], [3, 0], [4, 0], [5, 0], [6, 0]]);
  const line = L.checkWin(moves, 3, 0, 'host');
  assert.equal(line.length, 5);
  assert.ok(line.some((c) => c.x === 3 && c.y === 0));
});

// --- Room codes --------------------------------------------------------------

test('room codes: 6 chars from the unambiguous alphabet, mostly unique', () => {
  const seen = new Set();
  for (let i = 0; i < 1000; i++) {
    const code = L.generateRoomCode();
    assert.equal(code.length, 6);
    assert.match(code, /^[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{6}$/);
    seen.add(code);
  }
  assert.ok(seen.size > 990, `expected ~1000 unique codes, got ${seen.size}`);
});

// --- Validation ---------------------------------------------------------------

test('validation: playerToken length 8–80', () => {
  assert.equal(L.validatePlayerToken('1234567'), 'playerToken must be 8–80 chars');
  assert.equal(L.validatePlayerToken('12345678'), null);
  assert.equal(L.validatePlayerToken('x'.repeat(80)), null);
  assert.equal(L.validatePlayerToken('x'.repeat(81)), 'playerToken must be 8–80 chars');
  assert.equal(L.validatePlayerToken(42), 'playerToken must be a string');
});

test('validation: name length 1–24', () => {
  assert.equal(L.validateName(''), 'name must be 1–24 chars');
  assert.equal(L.validateName('Ha'), null);
  assert.equal(L.validateName('x'.repeat(25)), 'name must be 1–24 chars');
});

test('validation: coordinates are integers in -100000..100000', () => {
  assert.equal(L.validateCoord(0, 'x'), null);
  assert.equal(L.validateCoord(-100000, 'x'), null);
  assert.equal(L.validateCoord(100000, 'x'), null);
  assert.equal(L.validateCoord(100001, 'x'), 'x must be between -100000 and 100000');
  assert.equal(L.validateCoord(-100001, 'x'), 'x must be between -100000 and 100000');
  assert.equal(L.validateCoord(1.5, 'x'), 'x must be an integer');
  assert.equal(L.validateCoord('3', 'x'), 'x must be an integer');
});

test('validation: room code 4–8 alphanumeric', () => {
  assert.equal(L.validateRoomCode('ABC'), 'code must be 4–8 chars');
  assert.equal(L.validateRoomCode('ABCD'), null);
  assert.equal(L.validateRoomCode('ABCDEFGH'), null);
  assert.equal(L.validateRoomCode('ABCDEFGHI'), 'code must be 4–8 chars');
  assert.equal(L.validateRoomCode('AB CD'), 'code must be alphanumeric');
});

test('validation: avatar upload base64 100–400000 chars, mimeType <= 40', () => {
  const ok = 'a'.repeat(200);
  assert.equal(L.validateAvatarUpload(ok, 'image/jpeg'), null);
  assert.equal(L.validateAvatarUpload('a'.repeat(99), 'image/jpeg'), 'dataBase64 must be 100–400000 chars');
  assert.equal(L.validateAvatarUpload('a'.repeat(400001), 'image/jpeg'), 'dataBase64 must be 100–400000 chars');
  assert.equal(L.validateAvatarUpload('!!!'.repeat(100), 'image/jpeg'), 'dataBase64 must be valid base64');
  assert.equal(L.validateAvatarUpload(ok, 'x'.repeat(41)), 'mimeType must be 1–40 chars');
  assert.equal(L.validateAvatarUpload(ok, ''), 'mimeType must be 1–40 chars');
});

test('validation: leaderboard limit 1–100', () => {
  assert.equal(L.validateLimit(undefined), null);
  assert.equal(L.validateLimit(50), null);
  assert.equal(L.validateLimit(100), null);
  assert.equal(L.validateLimit(101), 'limit must be between 1 and 100');
  assert.equal(L.validateLimit(0), 'limit must be between 1 and 100');
  assert.equal(L.validateLimit(2.5), 'limit must be an integer');
});

test('validation: chat text 1–200 chars, not empty or whitespace-only', () => {
  assert.equal(L.validateChatText('a'), null);
  assert.equal(L.validateChatText('x'.repeat(200)), null);
  assert.equal(L.validateChatText('  hi  '), null); // surrounding spaces are kept (stored raw)
  assert.equal(L.validateChatText(''), 'text must be 1–200 chars');
  assert.equal(L.validateChatText('   '), 'text must not be empty');
  assert.equal(L.validateChatText('\n\t '), 'text must not be empty');
  assert.equal(L.validateChatText('x'.repeat(201)), 'text must be 1–200 chars');
  assert.equal(L.validateChatText(42), 'text must be a string');
  assert.equal(L.validateChatText(null), 'text must be a string');
});

// --- Hints (Mòpyon Premium) -------------------------------------------------

test('hints: utcDateString is the UTC date YYYY-MM-DD', () => {
  assert.equal(L.utcDateString(new Date('2026-12-04T02:03:56-05:00')), '2026-12-04'); // 07:03 UTC
  assert.equal(L.utcDateString(new Date('2026-12-04T23:30:00-05:00')), '2026-12-05'); // 04:30 UTC next day
  assert.match(L.utcDateString(), /^\d{4}-\d{2}-\d{2}$/);
});

test('hints: free user allowed 3 times, remaining counts down, 4th rejected', () => {
  const today = '2026-12-04';
  let state = { premium: false, hintsUsed: 0, hintsDay: null };
  let r = L.applyHintUse(state, today);
  assert.deepEqual(r, { allowed: true, remaining: 2, hintsUsed: 1, hintsDay: today });
  state = { premium: false, hintsUsed: r.hintsUsed, hintsDay: r.hintsDay };
  r = L.applyHintUse(state, today);
  assert.deepEqual(r, { allowed: true, remaining: 1, hintsUsed: 2, hintsDay: today });
  state = { premium: false, hintsUsed: r.hintsUsed, hintsDay: r.hintsDay };
  r = L.applyHintUse(state, today);
  assert.deepEqual(r, { allowed: true, remaining: 0, hintsUsed: 3, hintsDay: today });
  state = { premium: false, hintsUsed: r.hintsUsed, hintsDay: r.hintsDay };
  r = L.applyHintUse(state, today);
  assert.deepEqual(r, { allowed: false, remaining: 0, hintsUsed: 3, hintsDay: today });
});

test('hints: next UTC day resets the free count', () => {
  const r = L.applyHintUse({ premium: false, hintsUsed: 3, hintsDay: '2026-12-04' }, '2026-12-05');
  assert.deepEqual(r, { allowed: true, remaining: 2, hintsUsed: 1, hintsDay: '2026-12-05' });
});

test('hints: premium user unlimited — remaining -1, count never increments', () => {
  const today = '2026-12-04';
  let state = { premium: true, hintsUsed: 0, hintsDay: null };
  for (let i = 0; i < 5; i++) {
    const r = L.applyHintUse(state, today);
    assert.deepEqual(r, { allowed: true, remaining: -1, hintsUsed: 0, hintsDay: today });
    state = { premium: true, hintsUsed: r.hintsUsed, hintsDay: r.hintsDay };
  }
  // Premium on a new day also stays unlimited and does not carry the count.
  const r = L.applyHintUse({ premium: true, hintsUsed: 2, hintsDay: '2026-12-04' }, '2026-12-05');
  assert.deepEqual(r, { allowed: true, remaining: -1, hintsUsed: 0, hintsDay: '2026-12-05' });
});

test('hints: free allowance is 3 per day', () => {
  assert.equal(L.FREE_HINTS_PER_DAY, 3);
});

// --- Spectators + challenges (Dec 8, 2026) ---------------------------------

test('validateOptionalBoolean: true/false/absent pass, other types fail', () => {
  assert.equal(L.validateOptionalBoolean(true), null);
  assert.equal(L.validateOptionalBoolean(false), null);
  assert.equal(L.validateOptionalBoolean(undefined), null);
  assert.equal(L.validateOptionalBoolean(null), null);
  assert.equal(L.validateOptionalBoolean('yes'), 'must be a boolean');
  assert.equal(L.validateOptionalBoolean(1), 'must be a boolean');
});

test('validatePublicId: short URL-safe handles pass, tokens/names do not', () => {
  assert.equal(L.validatePublicId('Ab3_x-9'), null);
  assert.equal(L.validatePublicId(''), 'publicId must be 1–32 chars');
  assert.equal(L.validatePublicId('a b'), 'publicId must be URL-safe');
  assert.equal(L.validatePublicId('x'.repeat(33)), 'publicId must be 1–32 chars');
  assert.equal(L.validatePublicId(123), 'publicId must be a string');
});

test('validateChallengeId: server-issued ids pass, anything else fails', () => {
  assert.equal(L.validateChallengeId('ch_abcdef0123456789'), null);
  assert.equal(L.validateChallengeId(''), 'challengeId must be 1–64 chars');
  assert.equal(L.validateChallengeId('ch_abc def'), 'challengeId must be URL-safe');
  assert.equal(L.validateChallengeId(null), 'challengeId must be a string');
});
