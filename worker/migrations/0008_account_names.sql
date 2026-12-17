-- The owner's own names for accounts (finance_set_account_name), for banks whose own labels do
-- not tell accounts apart. Known only by the HMAC of the account's storage ID, as its history is,
-- so a name follows the account across reconnects; sealed whole.
CREATE TABLE account_names (
  account_id TEXT PRIMARY KEY,
  sealed TEXT NOT NULL,
  decided_at INTEGER NOT NULL
);
