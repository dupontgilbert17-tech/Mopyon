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
winner (if any) and rematch flags. The client polls this during online play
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
X/O seats; ratings update per finished game, not per rematch).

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

### 7. `leaveroom` — required: `code`, `playerToken`
Leaves a room: abandons a waiting room, or **forfeits** a game in progress
to the opponent (counts as a loss for Elo — see below).

### 8. `getleaderboard` — required: `playerToken`
Optional: `limit` (default 50, max 100).
Returns the Klasman: top players ranked by rating points, plus the calling
player's own rank, points, wins and losses.

### 9. `getprofile` — required: `playerToken`
Returns the calling player's profile as stored on the server (name, avatar
preset and uploaded photo URL), so the app can restore the avatar after the
device's local storage was cleared.

### 10. `uploadavatar` — required: `playerToken`, `dataBase64`, `mimeType`
Optional: `name` (max 24 chars), `avatarPreset`.
Stores the uploaded avatar photo as a blob and returns its key and URL.
Constraints: `dataBase64` is 100–400000 chars (~290 KB max image);
`mimeType` max 40 chars. Photos are downscaled client-side before upload.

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
| `createdAt` | for matchmaking order + cleanup of stale waiting rooms |

**avatars (blob storage)**
Keyed by `avatarBlobKey`, served over HTTPS. Must survive server restarts:
use object storage (S3-compatible) or a `bytea`/large-object column in
Postgres — not local disk on an ephemeral host.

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

- Turn order: host (X) moves first; strict alternation; reject out-of-turn
  and duplicate-cell moves (the artifact rejects these with `NOT_YOUR_TURN`).
- Only the two room members may call room actions (check `playerToken`).
- Room codes must be unique among active rooms; generate a short
  human-shareable code (4–8 chars, unambiguous characters).
- Clean up stale waiting rooms (e.g. older than 1 hour) so `findmatch`
  never hands out a dead room.
- Validate all inputs against the schemas above (lengths, integer ranges,
  base64 size) — the client is untrusted.

## Notes for the re-implementation

- Polling cadence is the client's choice (1–2 s during a game is fine);
  the server is stateless per request, so any Node framework
  (Express/Fastify) + Postgres works. No WebSocket needed.
- Keep the action names and request fields identical to this spec so the
  static client can be built against it without translation.
- The standalone server does **not** need to reproduce the Muse runtime —
  only these 13 actions and the tables above.
