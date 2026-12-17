-- The bank connections (Enable Banking session IDs, TrueLayer token records), under the
-- names the providers give them: D1 always reads its latest write, and TrueLayer replaces
-- the refresh token on every refresh. TrueLayer records are sealed with TOKEN_ENCRYPTION_KEY.
CREATE TABLE connection_records (
  name TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

-- One sync at a time: the scheduled one and Sync now never read the banks together.
CREATE TABLE sync_lock (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  holder TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);
