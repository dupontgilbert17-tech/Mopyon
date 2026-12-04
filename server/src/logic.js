'use strict';

/**
 * Pure game logic for Mòpyon — no I/O, no database.
 * Unit-tested in test/logic.test.js.
 */

const crypto = require('crypto');

// ---------------------------------------------------------------------------
// Elo rating (spec: K = 32, every player starts at 1000)
// ---------------------------------------------------------------------------

const ELO_K = 32;
const ELO_START = 1000;

/**
 * Standard Elo update for one finished game.
 * @param {number} winnerRating rating of the winner before the game
 * @param {number} loserRating  rating of the loser before the game
 * @returns {{ winnerRating: number, loserRating: number }}
 */
function applyElo(winnerRating, loserRating) {
  const expectedWinner = 1 / (1 + Math.pow(10, (loserRating - winnerRating) / 400));
  const expectedLoser = 1 - expectedWinner;
  return {
    winnerRating: winnerRating + Math.round(ELO_K * (1 - expectedWinner)),
    loserRating: loserRating + Math.round(ELO_K * (0 - expectedLoser)),
  };
}

// ---------------------------------------------------------------------------
// Five-in-a-row detection (infinite board)
// ---------------------------------------------------------------------------

const DIRECTIONS = [
  [1, 0], // horizontal
  [0, 1], // vertical
  [1, 1], // diagonal \
  [1, -1], // diagonal /
];

/**
 * After a move at (x, y) by `player`, check for five in a row.
 * @param {Array<{x:number,y:number,player:string}>} moves all moves so far
 *   (including the just-placed one)
 * @param {number} x
 * @param {number} y
 * @param {string} player 'host' | 'guest'
 * @returns {Array<{x:number,y:number}> | null} the 5 winning cells, or null
 */
function checkWin(moves, x, y, player) {
  const occupied = new Set();
  for (const m of moves) {
    if (m.player === player) occupied.add(`${m.x},${m.y}`);
  }

  for (const [dx, dy] of DIRECTIONS) {
    const run = [{ x, y }];
    // Walk backwards.
    for (let i = 1; ; i++) {
      const key = `${x - dx * i},${y - dy * i}`;
      if (!occupied.has(key)) break;
      run.unshift({ x: x - dx * i, y: y - dy * i });
    }
    // Walk forwards.
    for (let i = 1; ; i++) {
      const key = `${x + dx * i},${y + dy * i}`;
      if (!occupied.has(key)) break;
      run.push({ x: x + dx * i, y: y + dy * i });
    }
    if (run.length >= 5) {
      // Take 5 cells that include the just-placed move.
      const placedIdx = run.findIndex((c) => c.x === x && c.y === y);
      const start = Math.max(0, Math.min(placedIdx - 4, run.length - 5));
      return run.slice(start, start + 5);
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// Room codes: 4–8 chars, unambiguous alphabet (no 0/O, 1/I/l)
// ---------------------------------------------------------------------------

const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';

/** Generate a random room code (default length 6). */
function generateRoomCode(length = 6) {
  let code = '';
  for (let i = 0; i < length; i++) {
    code += CODE_ALPHABET[crypto.randomInt(CODE_ALPHABET.length)];
  }
  return code;
}

// ---------------------------------------------------------------------------
// Input validation (spec: the client is untrusted — validate everything)
// Returns an error string, or null when valid.
// ---------------------------------------------------------------------------

const COORD_MIN = -100000;
const COORD_MAX = 100000;

function isNonEmptyString(v) {
  return typeof v === 'string' && v.length > 0;
}

function validatePlayerToken(v) {
  if (typeof v !== 'string') return 'playerToken must be a string';
  if (v.length < 8 || v.length > 80) return 'playerToken must be 8–80 chars';
  return null;
}

function validateName(v) {
  if (typeof v !== 'string') return 'name must be a string';
  if (v.length < 1 || v.length > 24) return 'name must be 1–24 chars';
  return null;
}

function validateAvatarPreset(v) {
  if (v === undefined || v === null) return null;
  if (typeof v !== 'string') return 'avatarPreset must be a string';
  if (v.length > 24) return 'avatarPreset must be at most 24 chars';
  return null;
}

function validateAvatarBlobKey(v) {
  if (v === undefined || v === null) return null;
  if (typeof v !== 'string') return 'avatarBlobKey must be a string';
  if (v.length > 120) return 'avatarBlobKey must be at most 120 chars';
  return null;
}

function validateRoomCode(v) {
  if (typeof v !== 'string') return 'code must be a string';
  if (v.length < 4 || v.length > 8) return 'code must be 4–8 chars';
  if (!/^[A-Za-z0-9]+$/.test(v)) return 'code must be alphanumeric';
  return null;
}

function validateCoord(v, field) {
  if (typeof v !== 'number' || !Number.isInteger(v)) return `${field} must be an integer`;
  if (v < COORD_MIN || v > COORD_MAX) return `${field} must be between ${COORD_MIN} and ${COORD_MAX}`;
  return null;
}

function validateLimit(v) {
  if (v === undefined || v === null) return null;
  if (typeof v !== 'number' || !Number.isInteger(v)) return 'limit must be an integer';
  if (v < 1 || v > 100) return 'limit must be between 1 and 100';
  return null;
}

const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;

function validateAvatarUpload(dataBase64, mimeType) {
  if (typeof dataBase64 !== 'string') return 'dataBase64 must be a string';
  if (dataBase64.length < 100 || dataBase64.length > 400000) {
    return 'dataBase64 must be 100–400000 chars';
  }
  if (!BASE64_RE.test(dataBase64)) return 'dataBase64 must be valid base64';
  if (typeof mimeType !== 'string') return 'mimeType must be a string';
  if (mimeType.length < 1 || mimeType.length > 40) return 'mimeType must be 1–40 chars';
  return null;
}

/** Validate the optional profile fields shared by createroom/joinroom/findmatch. */
function validateProfileFields(body) {
  return (
    validatePlayerToken(body.playerToken) ||
    validateName(body.name) ||
    validateAvatarPreset(body.avatarPreset) ||
    validateAvatarBlobKey(body.avatarBlobKey)
  );
}

module.exports = {
  ELO_K,
  ELO_START,
  COORD_MIN,
  COORD_MAX,
  applyElo,
  checkWin,
  generateRoomCode,
  isNonEmptyString,
  validatePlayerToken,
  validateName,
  validateAvatarPreset,
  validateAvatarBlobKey,
  validateRoomCode,
  validateCoord,
  validateLimit,
  validateAvatarUpload,
  validateProfileFields,
};
