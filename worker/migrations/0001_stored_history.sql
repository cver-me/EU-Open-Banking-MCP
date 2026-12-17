-- The stored history: transactions, coverage, daily balances, metadata and sync runs.
CREATE TABLE IF NOT EXISTS stored_transactions (
  account_id TEXT NOT NULL,
  row_key TEXT NOT NULL,
  status TEXT NOT NULL,
  first_date TEXT,
  last_date TEXT,
  sealed TEXT NOT NULL,
  first_seen_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL,
  PRIMARY KEY (account_id, row_key)
);
CREATE INDEX IF NOT EXISTS stored_transactions_by_date ON stored_transactions (account_id, last_date);
CREATE TABLE IF NOT EXISTS account_coverage (
  account_id TEXT PRIMARY KEY,
  covered_from TEXT NOT NULL,
  covered_to TEXT NOT NULL,
  synced_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS balance_snapshots (
  account_id TEXT NOT NULL,
  snapshot_date TEXT NOT NULL,
  sealed TEXT NOT NULL,
  taken_at INTEGER NOT NULL,
  PRIMARY KEY (account_id, snapshot_date)
);
CREATE TABLE IF NOT EXISTS store_meta (
  name TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS sync_runs (
  started_at INTEGER PRIMARY KEY,
  finished_at INTEGER NOT NULL,
  trigger TEXT NOT NULL,
  accounts_synced INTEGER NOT NULL,
  accounts_failed INTEGER NOT NULL,
  transactions_saved INTEGER NOT NULL,
  error_codes TEXT NOT NULL
);
