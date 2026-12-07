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
