# Mòpyon server — API spec for the standalone backend

The game's online features currently run as server actions inside Muse's
hosted runtime (artifact slug `mopyon`). That runtime is not reachable from
a phone app, so the server must be re-implemented as a standalone service
before the Android app can offer online play.

This file is the complete functional spec, taken from the artifact's
published action list (request schemas read via `artifact.list_actions`,
2026-12-03). The standalone backend can keep these exact action names and
request shapes (as REST endpoints, e.g. `POST /api/createroom`), so the
future static client can call it directly.

## Identity

- Every request carries a `playerToken`: a client-generated random string,
  8–80 chars. It **is** the player's identity — there are no passwords,
  emails or accounts.
- Player display name: 1–24 chars.
- Avatar: either a preset id (`avatarPreset`, max 24 chars) or an uploaded
  photo reference (`avatarBlobKey`, max 120 chars).

## Actions

### 1. `createroom` — required: `playerToken`, `name`
Optional: `avatarPreset`, `avatarBlobKey`.
Creates an online room for the calling player as host (plays **X**) and
returns the room state with a shareable **room code (4–8 chars)**.

### 2. `joinroom` — required: `playerToken`, `name`, `code`
Optional: `avatarPreset`, `avatarBlobKey`.
Joins an existing waiting room by its code as the guest (plays **O**) and
returns the room state. Joining a non-existent / full / already-started room
is an error.

### 3. `findmatch` — required: `playerToken`, `name`
Optional: `avatarPreset`, `avatarBlobKey`.
Random matchmaking: joins the **oldest open waiting room** from another
player, or creates a new waiting room when nobody is available.

### 4. `getroomstate` — required: `code`, `playerToken`
Returns the current room state for **polling**: moves, whose turn it is,
winner (if any), rematch flags, draw flags, and the `chat` array (last 50
in-match messages, oldest first). The client polls this during online play
(no WebSocket).

### 5. `makemove` — required: `code`, `playerToken`, `x`, `y`
Places the calling player's symbol at board coordinates (`x`, `y` — integers
from −100000 to 100000; the board is infinite). The server must validate:
it is that player's turn, the cell is empty. After the move it checks for
**five in a row** (horizontal, vertical, diagonal) and records the winner
and the winning line.

### 6. `requestrematch` — required: `code`, `playerToken`
Records the calling player's rematch vote in a finished room. When **both**
players agree, the board resets and a new game starts (players keep their
X/O seats, but the first move **alternates**: the seat that did not open
the last game opens the new one — host, then guest, then host... — tracked
by the room's `starter`; ratings update per finished game, not per rematch).

### 6b. Draw offers — `offerdraw` / `acceptdraw` / `declinedraw`
All three take `code`, `playerToken`. Only during a game in progress
(`status = 'playing'`); otherwise `409 GAME_NOT_PLAYING`.
- `offerdraw` records the caller's offer (`drawHost` / `drawGuest` in room
  state, plus `drawOfferBy`: `'host' | 'guest' | null`). If the opponent
  already offered, offering back counts as agreement and the game ends
  drawn. Re-offering is idempotent.
- `acceptdraw` — the opponent accepts: the game ends **drawn**
  (`status = 'finished'`, `winner = null`, `draw = true`). Accepting your
  own offer, or accepting with no offer pending, returns
  `409 DRAW_NOT_OFFERED`.
- `declinedraw` clears any pending offer (idempotent — no error when
  nothing is pending); play continues.
A draw changes **no** Elo ratings and no win/loss counts. A move lapses
any pending draw offer. `getroomstate` exposes `drawHost`, `drawGuest`,
`drawOfferBy` and `draw`.

### 6c. `sendchat` — required: `code`, `playerToken`, `text`
In-match chat, only while the game is in progress (`status = 'playing'`);
otherwise `409 GAME_NOT_PLAYING` (waiting and finished rooms alike).
`text` is plain text, 1–200 chars raw length, and must not be empty or
whitespace-only (otherwise `400 VALIDATION_ERROR`). The message is stored
with the sender's seat (`host` / `guest`) and a snapshot of the sender's
display name at send time, plus a timestamp. No HTML escaping server-side
— the message is stored and returned verbatim; the client escapes on
render. No links/images — plain text only.
Returns the room state, whose `chat` field is the last **50** messages for
the room, oldest first: `[{ seat, name, text, createdAt }]`. `getroomstate`
returns the same `chat` array, so both players see new messages when
polling. Chat history is deleted with the room (`ON DELETE CASCADE`).

### 7. `leaveroom` — required: `code`, `playerToken`
Leaves a room: abandons a waiting room, or **forfeits** a game in progress
to the opponent (counts as a loss for Elo — see below).

### 8. `getleaderboard` — required: `playerToken`
Optional: `limit` (default 50, max 100).
Returns the Klasman: top players ranked by rating points, plus the calling
player's own rank, points, wins and losses.

### 9. `getprofile` — required: `playerToken`
Returns the calling player's profile as stored on the server (name, avatar
preset and uploaded photo URL, rating, wins/losses, plus `premium`,
`hintsUsed`, `hintsDay`), so the app can restore the avatar after the
device's local storage was cleared. The `host` / `guest` objects embedded
in room state carry the same `premium`, `hintsUsed`, `hintsDay` fields.

### 10. `uploadavatar` — required: `playerToken`, `dataBase64`, `mimeType`
Optional: `name` (max 24 chars), `avatarPreset`.
Stores the uploaded avatar photo as a blob and returns its key and URL.
Constraints: `dataBase64` is 100–400000 chars (~290 KB max image);
`mimeType` max 40 chars. Photos are downscaled client-side before upload.

### 11. `setpremiumtest` — required: `playerToken`
**TEST-ONLY.** Sets `premium = true` on the calling player's profile and
returns the updated profile (same shape as `getprofile`). It exists only
so the owner can preview premium features now. It performs **no payment**
and **MUST be replaced by Google Play Billing purchase verification at
publication** — a real $2 unlock must never be granted by this endpoint.
Unknown token → `404 PLAYER_NOT_FOUND`.

### 12. `usehint` — required: `playerToken`
Server-side hint accounting for the "Mòpyon Premium" pack. The server
compares the stored `hintsDay` with today's UTC date (`YYYY-MM-DD`):
if they differ, the daily count resets to 0 first.
- **Premium** players: allowed, `remaining = -1` (unlimited); the count
  is **not** incremented. Response: `{ allowed: true, remaining: -1, premium: true }`.
- **Free** players: 3 hints per UTC day. If `hintsUsed < 3`, the count is
  incremented and the response is `{ allowed: true, remaining: 3 - hintsUsed, premium: false }`.
  If the allowance is exhausted, the call is rejected with
  `409 HINTS_EXHAUSTED` and `{ allowed: false, remaining: 0, premium: false }`.
Unknown token → `404 PLAYER_NOT_FOUND`; bad token → `400 VALIDATION_ERROR`.

### 13. `listlive` — required: `playerToken`
Spectators (Dec 8, 2026). Returns the public rooms currently in progress,
newest first (max 50): `{ rooms: [{ code, status, host: { name, avatarPreset, avatarUrl, rating }, guest: {...} | null, moveCount, spectatorCount, createdAt }] }`.
Private rooms are never listed. No moves are included — only the count.

### 14. `watchroom` — required: `code`, `playerToken`
Spectator join + poll (Dec 8, 2026). Returns the full room state (same
shape as `getroomstate`, plus `watching: true`, `isPrivate` and
`spectatorCount`) and records the caller's presence as a spectator of that
room. Read-only: the caller never holds a seat and cannot move, chat, or
affect Elo, the timer, rematch or matchmaking. Works for waiting, playing
and finished rooms. A room member calling it is not counted as a
spectator. Unknown code → `404 ROOM_NOT_FOUND`.

### 15. `listonline` — required: `playerToken`, `name`
Optional: `avatarPreset`, `avatarBlobKey`.
Online players + challenges (Dec 8, 2026). This is the heartbeat: it
records the caller's presence (last_seen = now) and returns
`{ publicId, online, incoming, outgoing }`:
- `publicId` — the caller's short public handle (assigned on first call).
- `online` — players seen within the last ~2 minutes, excluding the
  caller, ordered by rating desc (max 50): `{ publicId, name, avatarPreset, avatarUrl, rating, wins, losses, inGame }`.
  `inGame` is true while the player is in a room currently playing.
  `playerToken` is never exposed — challenges use `publicId`.
- `incoming` — the oldest pending challenge addressed to the caller, or
  `null`: `{ challengeId, fromName, fromAvatarPreset, fromAvatarUrl, fromRating, toName, status, roomCode, createdAt }`.
- `outgoing` — the caller's recent challenges (newest first, max 5), same
  shape, so the challenger learns accept / decline / expire. `roomCode`
  is set once a challenge is accepted.

### 16. `sendchallenge` — required: `playerToken`, `targetPublicId`
Sends a match request to a player from the online list. The target must be
online (seen within ~2 min, else `409 TARGET_OFFLINE`) and not in a game
(else `409 TARGET_BUSY`). Unknown handle → `404 TARGET_NOT_FOUND`;
challenging yourself → `400 VALIDATION_ERROR`; an already-pending request
involving either player → `409 CHALLENGE_EXISTS`. Returns `201` with the
challenge (`challengeId`, `status: 'pending'`, challenger + target names).

### 17. `acceptchallenge` / `declinechallenge` — required: `playerToken`, `challengeId`
Only the challenged player may answer. Unknown id → `404 CHALLENGE_NOT_FOUND`;
answering someone else's request → `403 NOT_YOUR_CHALLENGE`; answering a
request that is no longer pending (accepted / declined / expired) →
`409 CHALLENGE_NOT_PENDING`. Unanswered requests expire after 60s.
- `acceptchallenge` creates a room (challenger hosts/X, accepter is
  guest/O, game starts immediately) and returns its full room state.
- `declinechallenge` marks the request declined; the challenger learns it
  on their next `listonline` poll. Returns `{ ok: true, challengeId, status: 'declined' }`.

## Data model

**players**
| field | notes |
|---|---|
| `playerToken` | primary key, 8–80 chars |
| `name` | 1–24 chars |
| `avatarPreset` | nullable, max 24 chars |
| `avatarBlobKey` | nullable, max 120 chars |
| `rating` | integer, starts at **1000** |
| `wins` / `losses` | integers, start at 0 |
| `premium` | boolean, default **false** — $2 one-time "Mòpyon Premium" unlock (no ads + all themes/symbols + unlimited hints + hardest "Gran Mèt" AI) |
| `hintsUsed` | integer, default 0 — free hints used on `hintsDay` |
| `hintsDay` | text `YYYY-MM-DD` (UTC date), null until the first hint — the day `hintsUsed` counts against; a new day resets the count |

**rooms**
| field | notes |
|---|---|
| `code` | primary key, 4–8 chars, shareable |
| `hostToken` / `guestToken` | guest null while waiting |
| `hostName` / `guestName`, avatars | snapshot for display |
| `moves` | ordered list of `{x, y, player}` |
| `turn` | whose move it is (`host` / `guest`) |
| `status` | `waiting` / `playing` / `finished` |
| `winner` | null / `host` / `guest` (+ `winLine`, the 5 winning cells) |
| `rematchHost` / `rematchGuest` | booleans |
| `is_private` | boolean, default `false` — private rooms are never listed in `listlive` and never handed out by `findmatch`; they can only be watched/joined with the code |
| `createdAt` | for matchmaking order + cleanup of stale waiting rooms |

**room_spectators** (Dec 8, 2026)
| field | notes |
|---|---|
| `room_code` | references `rooms(code)` `ON DELETE CASCADE` |
| `player_token` | spectator's token (no FK to players — a spectator may not have a profile yet) |
| `last_seen` | refreshed on every `watchroom` poll; a spectator counts while within ~30s |

**players** — additions (Dec 8, 2026): `public_id` (short public handle for the online list / challenges, unique; `playerToken` is never exposed) and `last_seen` (presence heartbeat; online = seen within ~2 min).

**challenges** (Dec 8, 2026)
| field | notes |
|---|---|
| `id` | primary key, `ch_` + hex |
| `from_token` / `to_token` | challenger / challenged player |
| `from_name`, `from_avatar_preset`, `from_avatar_blob_key`, `from_rating` | challenger snapshot at send time |
| `status` | `pending` / `accepted` / `declined` / `expired` (unanswered after 60s) |
| `room_code` | set on accept; null otherwise |
| `created_at` / `updated_at` | expiry + cleanup use `created_at` |

**avatars (blob storage)**
Keyed by `avatarBlobKey`, served over HTTPS. Must survive server restarts:
use object storage (S3-compatible) or a `bytea`/large-object column in
Postgres — not local disk on an ephemeral host.

**chat_messages**
| field | notes |
|---|---|
| `id` | bigserial primary key (also the tiebreaker for same-timestamp ordering) |
| `room_code` | references `rooms(code)` `ON DELETE CASCADE` |
| `seat` | `host` / `guest` |
| `sender_name` | display-name snapshot at send time |
| `text` | plain text, 1–200 chars (stored raw, no HTML escaping) |
| `created_at` | timestamp; room state shows the last 50, oldest first |

## Rating (Elo)

- Every player starts at **1000** points.
- Standard Elo with **K = 32**: verified in the artifact — two 1000-rated
  players exchanging a game moved exactly **+16 / −16** (winner 1016, loser
  984). Apply the same formula on every finished online game (win, loss,
  and forfeit). Draws are impossible (Five in a Row always has a winner;
  a forfeit counts as a loss).
- Update `wins`/`losses` together with the rating, in the same transaction
  as marking the room finished.

## Rules the server must enforce

- Turn order: host (X) moves first in a room's first game; after each agreed
  rematch the opener alternates (guest, then host, ...); strict alternation
  within a game; reject out-of-turn and duplicate-cell moves (the artifact
  rejects these with `NOT_YOUR_TURN`).
- Only the two room members may call room actions (check `playerToken`).
- Room codes must be unique among active rooms; generate a short
  human-shareable code (4–8 chars, unambiguous characters).
- Clean up stale waiting rooms (e.g. older than 1 hour) so `findmatch`
  never hands out a dead room.
- Validate all inputs against the schemas above (lengths, integer ranges,
  base64 size) — the client is untrusted.
- Spectators (Dec 8, 2026): `watchroom` is read-only — spectators never
  hold a seat and cannot move, chat, or affect Elo, the timer, rematch or
  matchmaking. `listlive` lists public playing rooms only; `findmatch`
  never matches a private room. `playerToken` is never returned for
  another player — the online list and challenges use `public_id`.
- Challenges (Dec 8, 2026): only the challenged player may accept/decline;
  a challenge expires unanswered after 60s; a player can have at most one
  pending outgoing and one pending incoming challenge at a time; a player
  in a game cannot be challenged (`TARGET_BUSY`).

## Notes for the re-implementation

- Polling cadence is the client's choice (1–2 s during a game is fine);
  the server is stateless per request, so any Node framework
  (Express/Fastify) + Postgres works. No WebSocket needed.
- Keep the action names and request fields identical to this spec so the
  static client can be built against it without translation.
- The standalone server does **not** need to reproduce the Muse runtime —
  only these 16 actions and the tables above.
