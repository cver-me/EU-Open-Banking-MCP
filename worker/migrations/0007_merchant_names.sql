-- The business name in each card payee's name, without the town the card network put after it,
-- as the Workers AI decision model read it (docs/payee-categories.md). Only finds pairs that may
-- be one payee. Known only by an HMAC of the payee key, sealed whole, like payee_categories.
CREATE TABLE merchant_names (
  payee_hash TEXT PRIMARY KEY,
  sealed TEXT NOT NULL,
  decided_at INTEGER NOT NULL
);
