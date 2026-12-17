-- What the owner adds to one transaction (a note today; more fields may follow), never filled in
-- by the Worker or a model on its own. Filed under the transaction's row key, like its history
-- row, and sealed whole with what the transaction looked like when annotated, so the sync can
-- carry the record over when a bank replaces the transaction under a new key (a pending payment
-- booked, a corrected entry reference). A record whose row is gone and could not be matched is
-- kept as it is, unattached, and tried again at later syncs.
CREATE TABLE transaction_annotations (
  account_id TEXT NOT NULL,
  row_key TEXT NOT NULL,
  sealed TEXT NOT NULL,
  decided_at INTEGER NOT NULL,
  PRIMARY KEY (account_id, row_key)
);
