-- How many unattended reads a day each account's bank allows, learned from its refusals
-- (ACCESS_EXCEEDED: the consent's frequencyPerDay). Scheduled syncs space an account's reads
-- to fit; Sync now, with the owner present, is never held back.
CREATE TABLE account_access (
  account_id TEXT PRIMARY KEY,
  runs_per_day INTEGER NOT NULL,
  learned_at INTEGER NOT NULL
);
