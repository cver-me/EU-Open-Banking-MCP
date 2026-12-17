-- Payees decided to be one merchant under another name (docs/payee-categories.md), by the
-- Workers AI decision model or the owner. Known only by an HMAC of the payee key, sealed whole,
-- like payee_categories.
CREATE TABLE same_payees (
  payee_hash TEXT PRIMARY KEY,
  sealed TEXT NOT NULL,
  decided_at INTEGER NOT NULL
);
