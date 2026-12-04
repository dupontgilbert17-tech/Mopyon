# Mòpyon server — public hosting evaluation

Date: 2026-12-03. Prices checked from public pricing pages / comparisons in
late November 2026; **re-check before paying** — free tiers change often.

## What the server has to do

The game server is a small HTTP API (no WebSocket — the client polls
`getroomstate`). Full spec: `SERVER_API.md`. In short:

- 10 REST-style actions: rooms (`createroom`, `joinroom`, `leaveroom`,
  `getroomstate`, `makemove`, `requestrematch`), matchmaking (`findmatch`),
  leaderboard (`getleaderboard`), profiles (`getprofile`, `uploadavatar`).
- A database for: players (token, name, avatar, rating, wins/losses) and
  rooms (code, host/guest, board moves, turn, winner, rematch votes).
  Rooms are short-lived; player ratings and leaderboards must persist.
- Avatar photo storage: uploaded photos (~290 KB max each) must survive
  server restarts — **not** local disk on a free/ephemeral host. Needs object
  storage (S3-compatible) or storing the image in the database.
- HTTPS (the Android app will only call an `https://` URL).
- Very light load at first: a handful of players, polling every 1–2 seconds
  during an online game. Any 512 MB instance is plenty.

## Options (verified November 2026)

| Host | Free option | Cheapest always-on | Sleeps? | DB note |
|---|---|---|---|---|
| **Render** | Yes — 750 instance-hours/mo, 512 MB, no card required | **$7/mo** Starter (512 MB) | Free tier sleeps after 15 min idle; ~30–60 s cold start | Free Postgres expires (about 30–90 days); paid Postgres needed for production |
| **Railway** | $5 trial credit, 30 days; then $1/mo usage credit | **$5/mo** Hobby (includes $5 usage) | Free plan sleeps after 5–10 min; Hobby never sleeps | Postgres draws from the same usage pool on one bill |
| **Fly.io** | No free tier for new orgs (short trial only: 2 VM-hours or 7 days) | **~$2.19/mo** (256 MB shared CPU) | No — metered, never sleeps | Managed Postgres is expensive (~$38/mo); use an external free Postgres instead |
| **DigitalOcean Droplet** | None | **$4/mo** (smallest Droplet) | Never sleeps | You manage the whole server yourself (OS, Node, DB, HTTPS) |
| **Vercel Hobby** | Free (non-commercial only) | $20/mo Pro | N/A (serverless) | **Not suitable** — no persistent server; would need a separate DB and a rewrite |
| **Heroku** | None since Nov 2022 | $5/mo Eco (sleeps after 30 min) | Yes on Eco | Eco + cheapest Postgres ≈ $10/mo |

Also worth checking when choosing (not price-verified here): a free-tier
managed Postgres such as Supabase or Neon for the database, and an
S3-compatible object store (e.g. Cloudflare R2) for avatar photos.

## Recommendation

1. **Testing now: Render free tier ($0).** Easiest start (connect a GitHub
   repo, automatic HTTPS, no card). Caveats: the server sleeps after 15 min
   idle — the first online move after a pause takes ~30–60 s to wake up —
   and the free Postgres expires, so treat test data as disposable.
2. **Production: Render Starter $7/mo + paid Postgres, or Railway Hobby
   $5/mo.** Both stay awake; Railway is simpler billing (one pool for app +
   DB), Render is simpler to set up. Either is fine for this game.
3. **Do not use Fly.io's managed Postgres** for this game — it costs far more
   than the app itself. If Fly.io is chosen, pair it with an external
   free-tier Postgres.

## What each option needs

- **An account on the host** (Render / Railway / Fly.io / …). Creating one
  needs an email + (for paid tiers) a payment method. Ha should create it
  with his own email if he will pay for it, or explicitly approve someone
  else creating it. **No account has been created.**
- **A Git repository with the server code** (the standalone backend from
  `SERVER_API.md` does not exist yet — it must be written first). Render and
  Railway deploy straight from GitHub; Fly.io deploys from the CLI.
- **Environment variables:** `DATABASE_URL` (Postgres), object-storage keys
  for avatars (or a decision to store avatars in the DB).
- **A custom domain is optional** — the host's free `https://…onrender.com`
  style URL works fine for the app.

## What is NOT needed

- No WebSocket server, no Redis, no load balancer, no CDN for v1.
- No separate hosting for the game client: the client ships **inside** the
  Android app (`www/`), so it needs no web host at all.
