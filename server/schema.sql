-- Mòpyon server schema (Postgres)
-- Apply with: psql "$DATABASE_URL" -f schema.sql
--   or:      npm run migrate   (runs this file via node/pg)

CREATE TABLE IF NOT EXISTS players (
  player_token   TEXT PRIMARY KEY,
  name           TEXT NOT NULL,
  avatar_preset  TEXT,
  avatar_blob_key TEXT,
  rating         INTEGER NOT NULL DEFAULT 1000,
  wins           INTEGER NOT NULL DEFAULT 0,
  losses         INTEGER NOT NULL DEFAULT 0,
  premium        BOOLEAN NOT NULL DEFAULT FALSE,
  hints_used     INTEGER NOT NULL DEFAULT 0,
  hints_day      TEXT,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT players_token_len CHECK (char_length(player_token) BETWEEN 8 AND 80),
  CONSTRAINT players_name_len  CHECK (char_length(name) BETWEEN 1 AND 24),
  CONSTRAINT players_preset_len CHECK (avatar_preset IS NULL OR char_length(avatar_preset) <= 24),
  CONSTRAINT players_blobkey_len CHECK (avatar_blob_key IS NULL OR char_length(avatar_blob_key) <= 120),
  CONSTRAINT players_rating_nonneg CHECK (rating >= 0),
  CONSTRAINT players_wins_nonneg CHECK (wins >= 0),
  CONSTRAINT players_losses_nonneg CHECK (losses >= 0),
  CONSTRAINT players_hints_nonneg CHECK (hints_used >= 0)
);

CREATE TABLE IF NOT EXISTS rooms (
  code          TEXT PRIMARY KEY,
  host_token    TEXT NOT NULL REFERENCES players(player_token),
  guest_token   TEXT REFERENCES players(player_token),
  host_name     TEXT NOT NULL,
  guest_name    TEXT,
  host_avatar_preset TEXT,
  guest_avatar_preset TEXT,
  host_avatar_blob_key TEXT,
  guest_avatar_blob_key TEXT,
  moves         JSONB NOT NULL DEFAULT '[]'::jsonb,
  turn          TEXT NOT NULL DEFAULT 'host' CHECK (turn IN ('host', 'guest')),
  starter       TEXT NOT NULL DEFAULT 'host' CHECK (starter IN ('host', 'guest')),
  status        TEXT NOT NULL DEFAULT 'waiting' CHECK (status IN ('waiting', 'playing', 'finished')),
  winner        TEXT CHECK (winner IS NULL OR winner IN ('host', 'guest')),
  win_line      JSONB,
  rematch_host  BOOLEAN NOT NULL DEFAULT FALSE,
  rematch_guest BOOLEAN NOT NULL DEFAULT FALSE,
  draw_host     BOOLEAN NOT NULL DEFAULT FALSE,
  draw_guest    BOOLEAN NOT NULL DEFAULT FALSE,
  draw          BOOLEAN NOT NULL DEFAULT FALSE,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT rooms_code_len CHECK (char_length(code) BETWEEN 4 AND 8)
);

-- Draw columns for databases created before the draw feature (Dec 3, 2026).
-- A draw is a two-step agreement like rematch: one player offers
-- (draw_host/draw_guest), the other accepts; draw=TRUE marks a drawn game.
ALTER TABLE rooms ADD COLUMN IF NOT EXISTS draw_host  BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE rooms ADD COLUMN IF NOT EXISTS draw_guest BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE rooms ADD COLUMN IF NOT EXISTS draw       BOOLEAN NOT NULL DEFAULT FALSE;

-- Alternating first player (Dec 6, 2026): starter records who opened the
-- last game in the room. On an agreed rematch it flips (host -> guest ->
-- host ...), so the two players take turns moving first instead of the
-- host (X) always opening every game. Seats never change — only the
-- first move alternates.
ALTER TABLE rooms ADD COLUMN IF NOT EXISTS starter TEXT NOT NULL DEFAULT 'host';

-- Spectators (Dec 8, 2026): rooms are public by default — anyone can watch
-- a live public match. The host may create a private room (is_private):
-- private rooms never appear in the live list and are never handed out by
-- random matchmaking; they can only be watched (or joined) with the code.
ALTER TABLE rooms ADD COLUMN IF NOT EXISTS is_private BOOLEAN NOT NULL DEFAULT FALSE;

-- Spectator presence (Dec 8, 2026): one row per (room, spectator token),
-- refreshed on every watchroom poll (1.5s). A spectator counts while
-- last_seen is within ~30s; stale rows are cleaned up periodically.
-- ON DELETE CASCADE: leaving/deleting a room drops its spectators.
CREATE TABLE IF NOT EXISTS room_spectators (
  room_code    TEXT NOT NULL REFERENCES rooms(code) ON DELETE CASCADE,
  player_token TEXT NOT NULL,
  last_seen    TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (room_code, player_token)
);

CREATE INDEX IF NOT EXISTS room_spectators_seen_idx
  ON room_spectators (last_seen);

-- Live matches list: public games in progress, newest first.
CREATE INDEX IF NOT EXISTS rooms_live_idx
  ON rooms (created_at DESC) WHERE status = 'playing' AND is_private = FALSE;

-- Online presence + challenges (Dec 8, 2026): "Moun an liy" (people online)
-- with match requests. last_seen is refreshed by any heartbeat/listonline
-- call and by in-game polling; a player counts as online while last_seen
-- is within ~2 minutes. public_id is the short public handle shown in the
-- online list — playerToken itself is NEVER exposed to other players.
ALTER TABLE players ADD COLUMN IF NOT EXISTS public_id TEXT UNIQUE;
ALTER TABLE players ADD COLUMN IF NOT EXISTS last_seen TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS players_last_seen_idx
  ON players (last_seen DESC);

-- Challenges: A challenges B (by B's public_id). status moves
-- pending -> accepted (room created, room_code set) / declined / expired
-- (no answer within 60s). room_code is set on accept; the challenger
-- learns it on their next listonline poll and joins via getroomstate.
CREATE TABLE IF NOT EXISTS challenges (
  id               TEXT PRIMARY KEY,
  from_token       TEXT NOT NULL REFERENCES players(player_token),
  to_token         TEXT NOT NULL REFERENCES players(player_token),
  from_name        TEXT NOT NULL,
  from_avatar_preset TEXT,
  from_avatar_blob_key TEXT,
  from_rating      INTEGER NOT NULL DEFAULT 1000,
  status           TEXT NOT NULL DEFAULT 'pending'
                   CHECK (status IN ('pending', 'accepted', 'declined', 'expired')),
  room_code        TEXT REFERENCES rooms(code) ON DELETE SET NULL,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS challenges_to_idx
  ON challenges (to_token, created_at DESC) WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS challenges_from_idx
  ON challenges (from_token, created_at DESC);

-- Premium / hints columns for databases created before the Premium pack
-- (Dec 4, 2026). premium: $1 one-time "Mòpyon Premium" unlock (no ads +
-- all themes/symbols + unlimited hints + hardest AI). hints_used /
-- hints_day: free players get 3 hints per UTC day; premium is unlimited.
ALTER TABLE players ADD COLUMN IF NOT EXISTS premium    BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE players ADD COLUMN IF NOT EXISTS hints_used INTEGER NOT NULL DEFAULT 0;
ALTER TABLE players ADD COLUMN IF NOT EXISTS hints_day  TEXT;

-- In-match chat (Dec 3, 2026): plain-text messages, last 50 shown per room.
-- Stored raw (no HTML escaping server-side — the client escapes on render).
-- Rooms are deleted by cleanup/leaveroom, so ON DELETE CASCADE keeps
-- messages from leaking.
CREATE TABLE IF NOT EXISTS chat_messages (
  id          BIGSERIAL PRIMARY KEY,
  room_code   TEXT NOT NULL REFERENCES rooms(code) ON DELETE CASCADE,
  seat        TEXT NOT NULL CHECK (seat IN ('host', 'guest')),
  sender_name TEXT NOT NULL,
  text        TEXT NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT chat_text_len CHECK (char_length(text) BETWEEN 1 AND 200)
);

CREATE INDEX IF NOT EXISTS chat_messages_room_idx
  ON chat_messages (room_code, created_at DESC, id DESC);

-- Matchmaking: oldest open waiting room first.
CREATE INDEX IF NOT EXISTS rooms_waiting_idx
  ON rooms (created_at) WHERE status = 'waiting';

-- Leaderboard: top players by rating.
CREATE INDEX IF NOT EXISTS players_rating_idx
  ON players (rating DESC);

CREATE TABLE IF NOT EXISTS avatars (
  blob_key   TEXT PRIMARY KEY,
  data       BYTEA NOT NULL,
  mime_type  TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT avatars_key_len CHECK (char_length(blob_key) <= 120),
  CONSTRAINT avatars_mime_len CHECK (char_length(mime_type) <= 40)
);
