# Mòpyon server

Standalone backend for the **Mòpyon** game (Five in a Row / Gomoku) — online
rooms, random matchmaking, Elo ratings + Klasman leaderboard, profiles with
photo avatars, in-match chat, and the "Mòpyon Premium" pack (hints).
Re-implements the 16 actions from `../SERVER_API.md` as REST
endpoints so the Android app can call them over HTTPS.

- **Stack:** Node 24, Express, Postgres (`pg`). No WebSocket — the client
  polls `getroomstate` every 1–2 s during a game.
- **Identity:** the client-generated `playerToken` (8–80 chars) *is* the
  player. No passwords, no accounts.
- **Avatars:** photos are stored as `bytea` in Postgres and served via
  `GET /api/avatar/:key` — no separate object storage, survives restarts.

## Endpoints

All actions are `POST /api/<action>` with a JSON body and return JSON.
Errors are `{ "error": { "code", "message" } }` with an HTTP status.

| Action | Required fields | What it does |
|---|---|---|
| `createroom` | `playerToken`, `name` | Host (X) creates a waiting room, returns room state + shareable code (4–8 chars) |
| `joinroom` | `playerToken`, `name`, `code` | Guest (O) joins a waiting room; game starts |
| `findmatch` | `playerToken`, `name` | Joins the oldest open waiting room, or creates one (`matched: true/false`) |
| `getroomstate` | `code`, `playerToken` | Current room state for polling: moves, turn, winner, `winLine`, rematch flags |
| `makemove` | `code`, `playerToken`, `x`, `y` | Places a stone (integers −100000…100000); checks five-in-a-row; out-of-turn and duplicate-cell moves are rejected with `NOT_YOUR_TURN` |
| `requestrematch` | `code`, `playerToken` | Records a rematch vote; when both agree the board resets (same X/O seats, first move alternates host → guest → host) |
| `offerdraw` | `code`, `playerToken` | Offers a draw during a game; if the opponent already offered, the game ends drawn |
| `acceptdraw` | `code`, `playerToken` | Accepts the opponent's draw offer — game ends drawn (`winner: null`, `draw: true`); no Elo change |
| `declinedraw` | `code`, `playerToken` | Clears a pending draw offer (idempotent); play continues |
| `sendchat` | `code`, `playerToken`, `text` | Sends an in-match chat message (plain text, 1–200 chars) during a game; returns room state with the `chat` array |
| `leaveroom` | `code`, `playerToken` | Abandons a waiting room, or forfeits a game in progress (counts as a loss for Elo) |
| `getleaderboard` | `playerToken` (+ optional `limit`, default 50, max 100) | Top players by rating + the caller's own rank/points/wins/losses |
| `getprofile` | `playerToken` | Stored profile (name, avatar, rating, wins/losses, `premium`, `hintsUsed`, `hintsDay`) — restores the avatar after local storage is cleared |
| `uploadavatar` | `playerToken`, `dataBase64`, `mimeType` (+ optional `name`, `avatarPreset`) | Stores a photo (base64 100–400000 chars, ~290 KB max), returns `avatarBlobKey` + `avatarUrl` |
| `setpremiumtest` | `playerToken` | **TEST-ONLY:** sets `premium = true` and returns the updated profile — preview unlock only, no payment; must be replaced by Play Billing verification at publication |
| `usehint` | `playerToken` | Hint accounting: free players get 3 hints per UTC day (`{ allowed, remaining, premium }`); premium is unlimited (`remaining: -1`); exhausted free allowance → `409 HINTS_EXHAUSTED` |

Plus `GET /health` and `GET /api/avatar/:key` (serves the stored photo).

**Optional fields** on `createroom` / `joinroom` / `findmatch`: `avatarPreset`
(max 24 chars), `avatarBlobKey` (max 120 chars).

**Elo:** K = 32, everyone starts at 1000. Two 1000-rated players exchange
exactly +16 / −16. Ratings and wins/losses update in the same transaction
that marks a game finished (win or forfeit).

**Room state shape** (returned by the room actions):
```json
{
  "code": "K7Q2XA", "status": "playing", "turn": "host",
  "winner": null, "winLine": null,
  "host": { "name": "Alice", "avatarPreset": null, "avatarUrl": null, "rating": 1000, "premium": false, "hintsUsed": 0, "hintsDay": null },
  "guest": { "name": "Bob", "avatarPreset": null, "avatarUrl": null, "rating": 1000, "premium": false, "hintsUsed": 0, "hintsDay": null },
  "moves": [{ "x": 0, "y": 0, "player": "host" }],
  "rematchHost": false, "rematchGuest": false,
  "drawHost": false, "drawGuest": false, "drawOfferBy": null, "draw": false,
  "chat": [{ "seat": "host", "name": "Alice", "text": "Bonjou!", "createdAt": "2026-12-03T10:00:00.000Z" }],
  "createdAt": "2026-12-03T10:00:00.000Z"
}
```

**Chat:** `sendchat` stores a plain-text message (1–200 chars, not empty or
whitespace-only) with the sender's seat and display-name snapshot, only
while the game is playing (`409 GAME_NOT_PLAYING` in waiting/finished
rooms). Room state carries the last 50 messages, oldest first, so both
players see them when polling `getroomstate`. Messages are stored raw —
no HTML escaping server-side; the client escapes on render. Chat history
is deleted with the room.

**Draws:** a draw is a two-step agreement like rematch — one player offers,
the other accepts, and the game ends drawn with no Elo change. A move lapses
any pending offer.

**Premium / hints:** the $2 one-time "Mòpyon Premium" pack is no ads + all
themes/symbols + unlimited hints + hardest "Gran Mèt" AI. The profile
carries `premium` (default `false`), `hintsUsed` and `hintsDay`
(UTC date `YYYY-MM-DD`, null until the first hint). `usehint` enforces the
allowance server-side: free players get 3 hints per UTC day (the count
resets when the stored day is not today), premium players are unlimited
(`remaining: -1`, count never increments), and an exhausted free allowance
is rejected with `409 HINTS_EXHAUSTED`. `setpremiumtest` is **TEST-ONLY**:
it flips `premium = true` so the owner can preview premium features now,
performs no payment, and **must be replaced by Google Play Billing
purchase verification at publication** — no real unlock may ever be
granted through it.

**Housekeeping:** waiting rooms older than 1 hour are deleted (on every
room request and every 10 minutes), so `findmatch` never hands out a dead
room. Finished rooms are kept 24 hours so the loser can still poll the
result, then deleted.

## Run it locally

Prerequisites: Node 20+ and a local Postgres (14+).

```sh
cd server
npm install

# 1. Create the database (once)
createdb mopyon
#    or: psql -c "CREATE DATABASE mopyon;"

# 2. Create the tables (once, and after any schema.sql change)
DATABASE_URL=postgres://localhost:5432/mopyon npm run migrate

# 3. Start the server
DATABASE_URL=postgres://localhost:5432/mopyon PORT=3000 npm start
#    -> listening on http://localhost:3000, health at /health
```

If your Postgres needs a user/password, put them in the URL:
`DATABASE_URL=postgres://mopyon:secret@localhost:5432/mopyon`.
Localhost URLs use plain (non-TLS) connections automatically; remote
Postgres URLs (e.g. Render) use TLS.

## Tests

```sh
npm test            # unit tests for Elo, win detection, validation (no DB needed)
npm run test:e2e    # end-to-end test against a running server (needs DATABASE_URL + server up)
                    #   BASE_URL=http://localhost:3000 node test/e2e.js
sh smoke-test.sh    # quick curl pass over every endpoint (needs server up)
```

## Deploy on Render (free tier, $0)

No account exists yet — Ha (or someone with his approval) must create it.

1. Push this folder (`server/`, with `render.yaml` at its root) to a GitHub
   repo. The `mopyon-android` repo root works: `render.yaml` lives in
   `server/render.yaml` and Render reads it from the repo root, so put the
   blueprint at the **repo root** or point Render at the `server/` directory
   — see note below.
2. In Render: **New → Blueprint**, pick the repo. Render creates:
   - web service **`mopyon-server`** (free, Node) — public URL will be
     `https://mopyon-server.onrender.com`
   - Postgres **`mopyon-db`** (free) — `DATABASE_URL` is wired automatically
   - `PUBLIC_URL` is set so avatar URLs come out as
     `https://mopyon-server.onrender.com/api/avatar/<key>`
3. The start command runs the migration (`npm run migrate && npm start`),
   so tables are created on first deploy.
4. Verify: `curl https://mopyon-server.onrender.com/health` → `{"ok":true,...}`

> **Blueprint location:** Render looks for `render.yaml` at the repo root.
> If the repo root is `mopyon-android/` (not `server/`), copy
> `server/render.yaml` to the repo root and change `rootDir: server` —
> it is already set correctly for that layout. If the repo root *is*
> `server/`, remove the `rootDir: server` line.

**Free-tier caveats (from `../HOSTING.md`):** the web service sleeps after
15 min idle (first request after a pause takes ~30–60 s to wake up) and the
free Postgres expires after ~30–90 days — treat test data as disposable.
Production: Render Starter $7/mo + paid Postgres, or Railway Hobby $5/mo.

## Configuration

| Variable | Required | Notes |
|---|---|---|
| `DATABASE_URL` | yes | Postgres connection string |
| `PORT` | no | Default 3000 (Render sets it) |
| `PUBLIC_URL` | no | Public base URL for avatar links; defaults to the request's own host |
| `DATABASE_SSL` | no | Set to `false` to force plain connections (default: TLS unless localhost) |
| `PG_POOL_MAX` | no | Postgres pool size, default 10 |

No secrets are stored in this repo. Never commit a `.env` file with a real
`DATABASE_URL`.
