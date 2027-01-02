-- Migration 0002: Unique-code guests table & wish moderation columns (pin / soft-hide)

CREATE TABLE IF NOT EXISTS guests (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  code TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  phone TEXT NOT NULL DEFAULT '',
  group_name TEXT NOT NULL DEFAULT '',
  notes TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_guests_code ON guests (code);

ALTER TABLE wishes ADD COLUMN is_pinned INTEGER NOT NULL DEFAULT 0;
ALTER TABLE wishes ADD COLUMN is_hidden INTEGER NOT NULL DEFAULT 0;
