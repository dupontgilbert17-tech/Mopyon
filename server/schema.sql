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
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT players_token_len CHECK (char_length(player_token) BETWEEN 8 AND 80),
  CONSTRAINT players_name_len  CHECK (char_length(name) BETWEEN 1 AND 24),
  CONSTRAINT players_preset_len CHECK (avatar_preset IS NULL OR char_length(avatar_preset) <= 24),
  CONSTRAINT players_blobkey_len CHECK (avatar_blob_key IS NULL OR char_length(avatar_blob_key) <= 120),
  CONSTRAINT players_rating_nonneg CHECK (rating >= 0),
  CONSTRAINT players_wins_nonneg CHECK (wins >= 0),
  CONSTRAINT players_losses_nonneg CHECK (losses >= 0)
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
