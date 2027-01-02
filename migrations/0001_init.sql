-- Initial D1 schema for ELInvite CMS & RSVP Guestbook

CREATE TABLE IF NOT EXISTS site_config (
  key TEXT PRIMARY KEY,
  data TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS wishes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  guests TEXT NOT NULL DEFAULT '1 Orang',
  status TEXT NOT NULL DEFAULT 'Hadir',
  message TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_wishes_created_at ON wishes (created_at DESC);
