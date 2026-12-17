-- How many accounts each run skipped to stay within a bank's daily allowance (see
-- account_access), so the last run's counts add up to the accounts stored.
ALTER TABLE sync_runs ADD COLUMN accounts_deferred INTEGER NOT NULL DEFAULT 0;
