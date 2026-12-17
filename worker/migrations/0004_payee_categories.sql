-- One spending category per payee (docs/payee-categories.md), decided by the Workers AI
-- decision model or set by the owner. The payee is known only by an HMAC of its key, and the
-- decision is sealed whole, like every other row.
CREATE TABLE payee_categories (
  payee_hash TEXT PRIMARY KEY,
  sealed TEXT NOT NULL,
  decided_at INTEGER NOT NULL
);
