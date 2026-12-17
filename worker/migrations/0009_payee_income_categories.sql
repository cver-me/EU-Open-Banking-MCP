-- One income category per payee, for the money it sends (docs/income-categories.md), decided by
-- the Workers AI decision model or set by the owner. Apart from payee_categories (spending), so
-- a payee can have both and each list has its own version. Known only by an HMAC of the payee
-- key, sealed whole, like payee_categories.
CREATE TABLE payee_income_categories (
  payee_hash TEXT PRIMARY KEY,
  sealed TEXT NOT NULL,
  decided_at INTEGER NOT NULL
);
