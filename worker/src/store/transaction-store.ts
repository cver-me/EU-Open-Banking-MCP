// The Worker's own copy of bank data, in D1 (EU jurisdiction). Banks share only about 90
// days of history and forget it when a consent is renewed; this copy keeps everything the
// scheduled sync has read. Every row is sealed whole: only the opaque account ID, the
// transaction's dates and its status are readable, because range queries need them.
import type { z } from "zod";
import {
  payeeCategorySchema, payeeIncomeCategorySchema, type CategoryDecisions, type CategoryDirection, type CategoryOf, type IncomeDecision, type PayeeCategory,
} from "../analysis/categories";
import { merchantNameSchema, type MerchantName } from "../analysis/same-payee-pairs";
import { samePayeeSchema, type SamePayee } from "../analysis/same-payees";
import type { DateRange } from "../analysis/periods";
import { transactionDates, type AccountSummary, type Balance, type ConnectionStatus, type Transaction } from "../finance";
import { appendTo } from "../lib/collections";
import { laterDate } from "../lib/dates";
import {
  fieldsOf, matchAnnotations, patched, sealedAnnotationSchema, withoutAccount,
  type Annotation, type AnnotationCandidate, type AnnotationPatch, type LostAnnotation, type SealedAnnotation,
} from "./annotations";
import { StoreCrypto } from "./crypto";
import { asStoreFailure, describeError, StoreUnavailableError } from "./errors";

// The tables come from migrations/, applied by `bun run deploy` before the Worker.

/** PSD2's most unattended reads a day; the schedule runs this often. */
export const DEFAULT_RUNS_PER_DAY = 4;
/** A learned allowance is tried again after this long: banks and consents change. */
const ACCESS_RELEARN_MS = 30 * 24 * 3_600_000;
// D1 binds at most 100 values a statement; a transaction row takes 8.
const ROWS_PER_INSERT = 12;
const KEPT_SYNC_RUNS = 200;
// Sealed with the key on first use; a key that cannot open it is not the stored rows' key.
const KEY_CHECK_NAME = "key_check";
const KEY_CHECK_PLAINTEXT = "finance-store key check v1";
const KEY_CHECK_AAD = "store_meta\u0000key_check";
const DIRECTORY_NAME = "directory";
const DATA_VERSION_NAME = "data_version";
const DIRECTORY_AAD = "store_meta\u0000directory";
/** How long the store's opening read waits before its one retry. */
const KEY_CHECK_RETRY_MS = 100;
/** A transaction with any date in [?1, ?2] (by its earliest and latest dates), or none at all. */
const IN_RANGE = "((first_date <= ?2 AND last_date >= ?1) OR first_date IS NULL)";
/**
 * Rows other than pending ones dated wholly in [?2, ?3], the days a complete read with
 * replaceBookedFrom answers for: save() deletes those the read did not return, and in the same
 * batch moves their records to the transactions that replace them.
 */
const REPLACED_BOOKED = "status != 'pending' AND first_date >= ?2 AND last_date BETWEEN ?2 AND ?3";
const COVERAGE_COLUMNS = "account_id, covered_from, covered_to, synced_at";

interface CoverageRow {
  account_id: string;
  covered_from: string;
  covered_to: string;
  synced_at: number;
}

function toCoverage(row: CoverageRow): StoredCoverage {
  return { from: row.covered_from, to: row.covered_to, syncedAt: row.synced_at };
}

/** The date range a complete sync has read for an account, and when it last did. */
export interface StoredCoverage {
  from: string;
  to: string;
  syncedAt: number;
}

export interface StoredTransaction {
  rowKey: string;
  transaction: Transaction;
}

/** An account as the last sync listed it, with the stable ID its history is filed under. */
export interface DirectoryEntry {
  provider: string;
  storageId: string;
  account: AccountSummary;
}

/** The accounts and bank connections as of the last sync; the tools list them from here. */
export interface Directory {
  accounts: DirectoryEntry[];
  connections: ConnectionStatus[];
  savedAt: number;
}

/** One account's latest stored balances, and when they were read. */
export interface LatestBalances {
  date: string;
  takenAt: number;
  balances: Balance[];
}

/** What TransactionStore.view read, keyed by storage ID. */
export interface StoredView {
  /** As the last sync saved it, with the owner's account names (nickname) added. */
  directory: Directory | undefined;
  coverage: Map<string, StoredCoverage>;
  transactions: Map<string, Transaction[]>;
  /** Each transaction's row key: opaque, and the same for that transaction in every read. */
  rowKeys: Map<Transaction, string>;
  balances: Map<string, LatestBalances>;
  /** Spending and income categories per payee key; undefined unless asked for, so "none stored" never looks like "not read". */
  categories?: CategoryDecisions;
  /** Same-payee decisions per payee key; undefined unless asked for. */
  samePayees?: Map<string, SamePayee>;
  /** The owner's records on the read accounts' transactions, by row key; undefined unless asked for. */
  annotations?: Map<string, Annotation>;
  /** The read accounts' records whose transaction is gone and not found again yet; undefined unless asked for. */
  unattachedAnnotations?: UnattachedAnnotation[];
}

/** A record whose transaction the bank no longer returns, kept until it is found again or removed. */
export interface UnattachedAnnotation {
  storageId: string;
  rowKey: string;
  annotation: Annotation;
}

/** What saveAnnotation did: nothing when the account has neither the transaction nor a record under that key. */
export type AnnotationSaved = { found: false } | { found: true; annotation: Annotation | undefined };

export interface SyncRun {
  startedAt: number;
  finishedAt: number;
  trigger: "scheduled" | "manual";
  accountsSynced: number;
  accountsFailed: number;
  /** Accounts a scheduled run skipped to stay within their bank's daily allowance. */
  accountsDeferred: number;
  transactionsSaved: number;
  /** Public error codes only (for example aspsp_rate_limited); never bank payloads. */
  errorCodes: string[];
}

export class TransactionStore {
  private readonly crypto: StoreCrypto;
  private readyPromise: Promise<void> | undefined;
  private readonly columns = new Map<string, Promise<string>>();

  constructor(private readonly db: D1Database, encryptionKey: string) {
    try {
      this.crypto = new StoreCrypto(encryptionKey);
    } catch {
      throw new StoreUnavailableError("key_invalid");
    }
  }

  /**
   * Checks the key, once per store (the Worker keeps one store per isolate). Later calls
   * reuse the same promise, and a failure is retried on the next. Throws
   * StoreUnavailableError when the key is not the one the stored rows were sealed with.
   */
  ready(): Promise<void> {
    this.readyPromise ??= asStoreFailure("database_error", () => this.checkKey());
    const ready = this.readyPromise;
    ready.catch(() => {
      if (this.readyPromise === ready) this.readyPromise = undefined;
    });
    return ready;
  }

  private async checkKey(): Promise<void> {
    let check = await this.keyCheck();
    if (check === undefined) {
      // A new database: seal the check with this key.
      await this.db
        .prepare("INSERT OR IGNORE INTO store_meta (name, value) VALUES (?, ?)")
        .bind(KEY_CHECK_NAME, await this.crypto.seal(KEY_CHECK_PLAINTEXT, KEY_CHECK_AAD))
        .run();
      // Read back: another isolate with another key may have written it first.
      check = await this.keyCheck();
    }
    if (check === undefined || !(await this.opens(check, KEY_CHECK_AAD, KEY_CHECK_PLAINTEXT))) {
      throw new StoreUnavailableError("key_mismatch");
    }
  }

  /**
   * Read again once if it fails, after a short wait: it is a new isolate's first query, where D1
   * sometimes fails for a moment.
   */
  private async keyCheck(): Promise<string | undefined> {
    const read = () => this.meta(KEY_CHECK_NAME).first<{ value: string }>();
    const row = await read().catch(async (error: unknown) => {
      console.warn(JSON.stringify({ message: "Key check read failed, retrying", ...describeError(error) }));
      await new Promise((resolve) => setTimeout(resolve, KEY_CHECK_RETRY_MS));
      return read();
    });
    return row?.value;
  }

  private async opens(sealed: string, aad: string, expected: string): Promise<boolean> {
    try {
      const plaintext = await this.crypto.open(sealed, aad);
      return plaintext === expected;
    } catch {
      return false;
    }
  }

  private meta(name: string): D1PreparedStatement {
    return this.db.prepare("SELECT value FROM store_meta WHERE name = ?").bind(name);
  }

  private setMeta(name: string, value: string): D1PreparedStatement {
    return this.db.prepare("INSERT OR REPLACE INTO store_meta (name, value) VALUES (?, ?)").bind(name, value);
  }

  private sealJson(value: unknown, aad: string): Promise<string> {
    return this.crypto.seal(JSON.stringify(value), aad);
  }

  private async openJson<T>(sealed: string, aad: string): Promise<T> {
    return JSON.parse(await this.openRow(sealed, aad)) as T;
  }

  private async openRow(sealed: string, aad: string): Promise<string> {
    try {
      return await this.crypto.open(sealed, aad);
    } catch (error) {
      // Which row, never what it holds: its table, account ID and row key (an HMAC) or date.
      console.error(JSON.stringify({ message: "Stored row unreadable", row: aad.split("\u0000").join("/"), ...describeError(error) }));
      throw new StoreUnavailableError("row_unreadable");
    }
  }

  /**
   * What the database holds for an account: an HMAC of its storage ID, so neither bank
   * account IDs nor identification hashes are stored in the clear.
   */
  private column(storageId: string): Promise<string> {
    let column = this.columns.get(storageId);
    if (column === undefined) {
      column = this.crypto.rowKey(`account\u0000${storageId}`);
      this.columns.set(storageId, column);
    }
    return column;
  }

  /** Every database call goes through here, so a D1 failure is a store failure. */
  private query<T>(operation: () => Promise<T>): Promise<T> {
    return asStoreFailure("database_error", async () => {
      await this.ready();
      return operation();
    });
  }

  /**
   * How many unattended runs a day the account's bank allows, as learned from its refusals.
   * Undefined until a refusal taught us, or once the lesson is older than ACCESS_RELEARN_MS.
   */
  runsPerDay(storageId: string, now: number): Promise<number | undefined> {
    return this.query(async () => {
      const row = await this.db
        .prepare("SELECT runs_per_day FROM account_access WHERE account_id = ? AND learned_at > ?")
        .bind(await this.column(storageId), now - ACCESS_RELEARN_MS)
        .first<{ runs_per_day: number }>();
      return row?.runs_per_day;
    });
  }

  /** The bank refused an unattended read: allow one run a day fewer (at least one). */
  lowerRunsPerDay(storageId: string, now: number): Promise<void> {
    return this.query(async () => {
      await this.db
        .prepare(
          `INSERT INTO account_access (account_id, runs_per_day, learned_at) VALUES (?1, ?2, ?3)
           ON CONFLICT (account_id) DO UPDATE SET
             runs_per_day = CASE WHEN account_access.learned_at > ?4 THEN max(1, account_access.runs_per_day - 1) ELSE ?2 END,
             learned_at = ?3`,
        )
        .bind(await this.column(storageId), DEFAULT_RUNS_PER_DAY - 1, now, now - ACCESS_RELEARN_MS)
        .run();
    });
  }

  /** `storageId`: the account's stable ID (see FinanceReader.storageIds), not its session ID. */
  coverage(storageId: string): Promise<StoredCoverage | undefined> {
    return this.query(async () => {
      const account = await this.column(storageId);
      const row = await this.db
        .prepare(`SELECT ${COVERAGE_COLUMNS} FROM account_coverage WHERE account_id = ?`)
        .bind(account)
        .first<CoverageRow>();
      return row === null ? undefined : toCoverage(row);
    });
  }

  /** Stored transactions with any date in the range, plus any with no date at all. */
  read(storageId: string, range: DateRange): Promise<StoredTransaction[]> {
    return this.query(async () => {
      const account = await this.column(storageId);
      const { results } = await this.db
        .prepare(`SELECT row_key, sealed FROM stored_transactions WHERE account_id = ?3 AND ${IN_RANGE}`)
        .bind(range.dateFrom, range.dateTo, account)
        .all<{ row_key: string; sealed: string }>();
      return Promise.all(results.map(async (row) => ({
        rowKey: row.row_key,
        transaction: await this.openJson<Transaction>(row.sealed, transactionAad(account, row.row_key)),
      })));
    });
  }

  /** Opaque row keys for transactions as one bank read returned them, in the same order. */
  private rowKeys(storageId: string, transactions: readonly Transaction[]): Promise<string[]> {
    const seen = new Map<string, number>();
    return Promise.all(transactions.map((transaction) => {
      const material = identityMaterial(transaction);
      const occurrence = seen.get(material) ?? 0;
      seen.set(material, occurrence + 1);
      return this.crypto.rowKey(`${storageId}\u0000${material}\u0000${occurrence}`);
    }));
  }

  /**
   * Saves what one bank read returned for `window`. Booked transactions are added or
   * updated. A complete read is also the truth about pending ones: the old pending rows
   * are replaced, and the account's coverage grows to include the window. An incomplete
   * read only adds booked rows, so a cut-short read never hides anything.
   *
   * With `replaceBookedFrom`, a complete read is the truth about booked rows too, from that
   * day to the window's end: a stored row dated wholly in those days that the read did not
   * return is deleted. A bank that corrects a booked transaction (its date, or its order in
   * the day) can return it under a new entry reference, and the old row would otherwise stay
   * as a duplicate. Give it only for days the bank is sure to have answered in full.
   */
  save(
    storageId: string,
    window: { dateFrom: string; dateTo: string },
    transactions: readonly Transaction[],
    { complete, now, replaceBookedFrom }: { complete: boolean; now: number; replaceBookedFrom?: string },
  ): Promise<number> {
    return this.query(async () => {
      const account = await this.column(storageId);
      // Never beyond the days this read covered, whatever the caller asks.
      const replaceFrom = complete && replaceBookedFrom !== undefined ? laterDate(replaceBookedFrom, window.dateFrom) : undefined;
      const [keys, records] = await Promise.all([
        this.rowKeys(storageId, transactions),
        this.annotationRecords(account, replaceFrom, window.dateTo),
      ]);
      const rows = await Promise.all(transactions.map(async (transaction, index) => {
        const rowKey = keys[index]!;
        const dates = transactionDates(transaction);
        return {
          rowKey,
          transaction,
          firstDate: dates[0] ?? null,
          lastDate: dates.at(-1) ?? null,
          sealed: await this.sealJson(transaction, transactionAad(account, rowKey)),
        };
      }));
      const kept = complete ? rows : rows.filter((row) => row.transaction.status !== "pending");
      const carried = await this.carryAnnotations(account, records, kept, complete);

      const statements: D1PreparedStatement[] = [];
      if (complete) {
        statements.push(this.db
          .prepare("DELETE FROM stored_transactions WHERE account_id = ? AND status = 'pending'")
          .bind(account));
      }
      // Up to ROWS_PER_INSERT rows a statement: a two-year backfill is a few dozen
      // statements, not thousands.
      for (let start = 0; start < kept.length; start += ROWS_PER_INSERT) {
        const chunk = kept.slice(start, start + ROWS_PER_INSERT);
        statements.push(this.db
          .prepare(
            `INSERT INTO stored_transactions
               (account_id, row_key, status, first_date, last_date, sealed, first_seen_at, last_seen_at)
             VALUES ${chunk.map(() => "(?, ?, ?, ?, ?, ?, ?, ?)").join(", ")}
             ON CONFLICT (account_id, row_key) DO UPDATE SET
               status = excluded.status, first_date = excluded.first_date, last_date = excluded.last_date,
               sealed = excluded.sealed, last_seen_at = excluded.last_seen_at`,
          )
          .bind(...chunk.flatMap((row) =>
            [account, row.rowKey, row.transaction.status, row.firstDate, row.lastDate, row.sealed, now, now])));
      }
      if (replaceFrom !== undefined) {
        // Every row this read returned was just stamped with `now`; the rest are gone from the bank.
        statements.push(this.db
          .prepare(`DELETE FROM stored_transactions WHERE account_id = ?1 AND ${REPLACED_BOOKED} AND last_seen_at != ?4`)
          .bind(account, replaceFrom, window.dateTo, now));
      }
      if (complete) {
        // Coverage only grows when the new window touches what is already covered;
        // after a gap it restarts at the window, so it never claims days it has not read.
        statements.push(this.db
          .prepare(
            `INSERT INTO account_coverage (account_id, covered_from, covered_to, synced_at)
             VALUES (?1, ?2, ?3, ?4)
             ON CONFLICT (account_id) DO UPDATE SET
               covered_from = CASE WHEN ?2 <= date(account_coverage.covered_to, '+1 day')
                                   THEN min(account_coverage.covered_from, ?2) ELSE ?2 END,
               covered_to = CASE WHEN ?2 <= date(account_coverage.covered_to, '+1 day')
                                 THEN max(account_coverage.covered_to, ?3) ELSE ?3 END,
               synced_at = ?4`,
          )
          .bind(account, window.dateFrom, window.dateTo, now));
      }
      statements.push(...carried);
      // One batch is one transaction: the pending rows, the new rows, the coverage change and
      // the owner's records carried over go together or not at all, so a failed save never
      // leaves an account half-written.
      await this.commit(statements);
      return kept.length;
    });
  }

  /**
   * The account's records on transactions, each with its row's status (null when the row is gone)
   * and whether the row lies in the days this save replaces (REPLACED_BOOKED, with `replaceFrom`
   * and `dateTo`), so that it goes unless the read returned it.
   */
  private async annotationRecords(account: string, replaceFrom: string | undefined, dateTo: string): Promise<AnnotationRecord[]> {
    const { results } = await this.db
      .prepare(
        `SELECT a.row_key, a.sealed, a.decided_at, t.status,
           EXISTS (SELECT 1 FROM stored_transactions WHERE account_id = ?1 AND row_key = a.row_key AND ${REPLACED_BOOKED}) AS replaced
         FROM transaction_annotations a
         LEFT JOIN stored_transactions t ON t.account_id = a.account_id AND t.row_key = a.row_key
         WHERE a.account_id = ?1`,
      )
      .bind(account, replaceFrom ?? null, dateTo)
      .all<AnnotationRecord>();
    return results;
  }

  /**
   * The statements that move the owner's records off rows this save deletes (or off rows gone
   * before it) onto the transaction in this read that is clearly the same payment
   * (matchAnnotations). Nothing to write for an account without records, the usual case.
   * A record the owner changes meanwhile is left where it is (its decided_at no longer matches),
   * and a later save tries again, as it does for every record left unattached.
   */
  private async carryAnnotations(
    account: string,
    records: readonly AnnotationRecord[],
    kept: ReadonlyArray<{ rowKey: string; transaction: Transaction }>,
    complete: boolean,
  ): Promise<D1PreparedStatement[]> {
    if (records.length === 0) return [];
    const returned = new Set(kept.map(({ rowKey }) => rowKey));
    // As save() deletes them: a complete read's pending rows, and replaced booked ones it did not return.
    const losing = records.filter((record) => !returned.has(record.row_key) &&
      (record.status === null || (record.status === "pending" ? complete : record.replaced === 1)));
    if (losing.length === 0) return [];

    const opened = (await Promise.all(losing.map(async (record) => {
      const annotation = await this.openAnnotation(account, record.row_key, record.sealed, record.decided_at);
      return annotation === undefined ? [] : [{ record, annotation }];
    }))).flat();
    const annotatedKeys = new Set(records.map(({ row_key }) => row_key));
    const open = kept.filter(({ rowKey }) => !annotatedKeys.has(rowKey));
    const { results: stored } = await this.db
      .prepare("SELECT row_key FROM stored_transactions WHERE account_id = ?1 AND row_key IN (SELECT value FROM json_each(?2))")
      .bind(account, JSON.stringify(open.map(({ rowKey }) => rowKey)))
      .all<{ row_key: string }>();
    const known = new Set(stored.map(({ row_key }) => row_key));
    const candidates: AnnotationCandidate[] = open.map(({ rowKey, transaction }) => ({ rowKey, transaction, isNew: !known.has(rowKey) }));
    const lost: LostAnnotation[] = opened.map(({ record, annotation }) =>
      ({ rowKey: record.row_key, transaction: annotation.transaction, lostNow: record.status !== null }));
    const moves = matchAnnotations(lost, candidates);
    const transactionOf = new Map(kept.map(({ rowKey, transaction }) => [rowKey, transaction]));

    // Matched, not yet moved: the save's batch moves them, and skips a record the owner changed meanwhile.
    const newlyLost = lost.filter(({ lostNow }) => lostNow).length;
    if (moves.size > 0 || newlyLost > 0) {
      console.log(JSON.stringify({ message: "Transaction annotations matched to carry over", lost: opened.length, newlyLost, matched: moves.size }));
    }
    return Promise.all(opened.flatMap(({ record, annotation }) => {
      const to = moves.get(record.row_key);
      if (to === undefined) return [];
      const sealed: SealedAnnotation = { ...fieldsOf(annotation), transaction: withoutAccount(transactionOf.get(to)!) };
      return [this.sealJson(sealed, annotationAad(account, to)).then((value) => this.db
        // OR IGNORE: should the owner annotate the new row meanwhile, their record there stays.
        .prepare(
          `UPDATE OR IGNORE transaction_annotations SET row_key = ?1, sealed = ?2
           WHERE account_id = ?3 AND row_key = ?4 AND decided_at = ?5`,
        )
        .bind(to, value, account, record.row_key, record.decided_at))];
    }));
  }

  /**
   * Changes the owner's record on one transaction (`rowKey`, its whole row key, as findRow gives
   * it for an id), or on a record whose transaction is gone: fields given as null are cleared, and
   * a record left with none is deleted. The record keeps what the transaction looks like now, so
   * the sync can find it again. Not found when the transaction is gone and its record cannot be
   * read: there is nothing left to file a new value under.
   */
  saveAnnotation(storageId: string, rowKey: string, patch: AnnotationPatch, now: number): Promise<AnnotationSaved> {
    return this.query(async () => {
      const account = await this.column(storageId);
      const [transactionRows, recordRows] = await this.db.batch<Record<string, unknown>>([
        this.db.prepare("SELECT sealed FROM stored_transactions WHERE account_id = ?1 AND row_key = ?2").bind(account, rowKey),
        this.db.prepare("SELECT sealed, decided_at FROM transaction_annotations WHERE account_id = ?1 AND row_key = ?2").bind(account, rowKey),
      ]);
      const transactionRow = transactionRows?.results[0] as { sealed: string } | undefined;
      const recordRow = recordRows?.results[0] as { sealed: string; decided_at: number } | undefined;
      if (transactionRow === undefined && recordRow === undefined) return { found: false };

      // One that cannot be read is replaced: the owner is setting it again.
      const existing = recordRow === undefined ? undefined : await this.openAnnotation(account, rowKey, recordRow.sealed, recordRow.decided_at);
      const transaction = transactionRow !== undefined
        ? withoutAccount(await this.openJson<Transaction>(transactionRow.sealed, transactionAad(account, rowKey)))
        : existing?.transaction;
      const fields = patched(existing === undefined ? undefined : fieldsOf(existing), patch);
      if (fields !== undefined && transaction === undefined) return { found: false };
      if (fields === undefined || transaction === undefined) {
        if (recordRow !== undefined) {
          await this.commit([this.db.prepare("DELETE FROM transaction_annotations WHERE account_id = ?1 AND row_key = ?2").bind(account, rowKey)]);
        }
        return { found: true, annotation: undefined };
      }
      const sealed: SealedAnnotation = { ...fields, transaction };
      await this.commit([this.db
        .prepare(
          `INSERT INTO transaction_annotations (account_id, row_key, sealed, decided_at) VALUES (?1, ?2, ?3, ?4)
           ON CONFLICT (account_id, row_key) DO UPDATE SET sealed = excluded.sealed, decided_at = excluded.decided_at`,
        )
        .bind(account, rowKey, await this.sealJson(sealed, annotationAad(account, rowKey)), now)]);
      return { found: true, annotation: { ...sealed, decidedAt: now } };
    });
  }

  /**
   * The transaction, or the record kept for one that is gone, whose row key starts with `prefix`
   * (a transaction's public id), among `storageIds`' accounts: its account and whole row key.
   * Undefined when none matches, and when more than one does: a note is never set on a guess.
   */
  findRow(prefix: string, storageIds: readonly string[]): Promise<{ storageId: string; rowKey: string } | undefined> {
    return this.query(async () => {
      const storageIdOf = await this.storageIdsByColumn(storageIds);
      // Row keys are base64url, every character below "~": the keys from `prefix` up to `prefix~`
      // are those that start with it, a search of each table's primary key.
      const { results } = await this.db
        .prepare(
          `SELECT account_id, row_key FROM stored_transactions
             WHERE account_id IN (SELECT value FROM json_each(?1)) AND row_key >= ?2 AND row_key < ?2 || '~'
           UNION SELECT account_id, row_key FROM transaction_annotations
             WHERE account_id IN (SELECT value FROM json_each(?1)) AND row_key >= ?2 AND row_key < ?2 || '~'`,
        )
        .bind(JSON.stringify([...storageIdOf.keys()]), prefix)
        .all<{ account_id: string; row_key: string }>();
      const [found] = results;
      return results.length === 1 ? { storageId: storageIdOf.get(found!.account_id)!, rowKey: found!.row_key } : undefined;
    });
  }

  /** `storageIds` by the column the database knows each account by: an HMAC of its storage ID. */
  private async storageIdsByColumn(storageIds: readonly string[]): Promise<Map<string, string>> {
    return new Map(await Promise.all(storageIds.map(async (storageId) => [await this.column(storageId), storageId] as const)));
  }

  /**
   * One stored record, or undefined when it cannot be read or no longer fits its schema: logged
   * and left out, never an error for every read. The row stays, so nothing the owner wrote is
   * deleted for it.
   */
  private async openAnnotation(account: string, rowKey: string, sealed: string, decidedAt: number): Promise<Annotation | undefined> {
    const opened = await this.openChecked(sealed, annotationAad(account, rowKey), sealedAnnotationSchema, "Transaction annotation", { account, rowKey });
    return opened === undefined ? undefined : { ...(opened as SealedAnnotation), decidedAt };
  }

  /** One snapshot per account per day; a later read the same day replaces it. */
  saveBalances(snapshotDate: string, accounts: ReadonlyArray<{ storageId: string; balances: Balance[] }>, now: number): Promise<void> {
    return this.query(async () => {
      const statements = await Promise.all(accounts.map(async ({ storageId, balances }) => {
        const account = await this.column(storageId);
        return this.db
          .prepare(
            `INSERT INTO balance_snapshots (account_id, snapshot_date, sealed, taken_at) VALUES (?1, ?2, ?3, ?4)
             ON CONFLICT (account_id, snapshot_date) DO UPDATE SET sealed = excluded.sealed, taken_at = excluded.taken_at`,
          )
          .bind(account, snapshotDate, await this.sealJson(balances, balanceAad(account, snapshotDate)), now);
      }));
      await this.commit(statements);
    });
  }

  /** The latest snapshot of an account's balances, and when it was taken. */
  latestBalances(storageId: string): Promise<LatestBalances | undefined> {
    return this.query(async () => {
      const account = await this.column(storageId);
      const row = await this.db
        .prepare(
          `SELECT snapshot_date, sealed, taken_at FROM balance_snapshots
           WHERE account_id = ? ORDER BY snapshot_date DESC LIMIT 1`,
        )
        .bind(account)
        .first<{ snapshot_date: string; sealed: string; taken_at: number }>();
      if (row === null) return undefined;
      return {
        date: row.snapshot_date,
        takenAt: row.taken_at,
        balances: await this.openJson<Balance[]>(row.sealed, balanceAad(account, row.snapshot_date)),
      };
    });
  }

  /**
   * What one tool call needs, in a single D1 round trip: the account list, every account's
   * coverage, and on request every stored transaction and the latest balances. Rows are
   * opened only for `accountId` when one is given. Keyed by storage ID.
   */
  view(options: {
    transactions?: boolean; balances?: boolean; categories?: boolean; samePayees?: boolean; annotations?: boolean; accountId?: string;
  } = {}): Promise<StoredView> {
    return this.query(async () => {
      const statements = [
        this.meta(DIRECTORY_NAME),
        this.db.prepare(`SELECT ${COVERAGE_COLUMNS} FROM account_coverage`),
        this.db.prepare("SELECT account_id, sealed FROM account_names"),
      ];
      if (options.transactions === true) {
        statements.push(this.db.prepare("SELECT account_id, row_key, sealed FROM stored_transactions"));
      }
      if (options.balances === true) {
        statements.push(this.db.prepare(
          `SELECT b.account_id, b.snapshot_date, b.sealed, b.taken_at FROM balance_snapshots b
           JOIN (SELECT account_id, max(snapshot_date) AS latest FROM balance_snapshots GROUP BY account_id) m
             ON m.account_id = b.account_id AND m.latest = b.snapshot_date`,
        ));
      }
      if (options.categories === true) statements.push(this.payeeRows(CATEGORY_TABLES.out), this.payeeRows(CATEGORY_TABLES.in));
      if (options.samePayees === true) statements.push(this.payeeRows("same_payees"));
      if (options.annotations === true) {
        statements.push(this.db.prepare(
          `SELECT a.account_id, a.row_key, a.sealed, a.decided_at,
             EXISTS (SELECT 1 FROM stored_transactions t WHERE t.account_id = a.account_id AND t.row_key = a.row_key) AS attached
           FROM transaction_annotations a`,
        ));
      }
      const [directoryRows, coverageRows, nameRows, ...rest] = await this.db.batch<Record<string, unknown>>(statements);
      const transactionRows = (options.transactions === true ? rest.shift()?.results ?? [] : []) as
        Array<{ account_id: string; row_key: string; sealed: string }>;
      const balanceRows = (options.balances === true ? rest.shift()?.results ?? [] : []) as
        Array<{ account_id: string; snapshot_date: string; sealed: string; taken_at: number }>;
      const categoryRows = options.categories === true
        ? [rest.shift()?.results ?? [], rest.shift()?.results ?? []] as unknown as [PayeeRow[], PayeeRow[]]
        : undefined;
      const samePayeeRows = options.samePayees === true ? (rest.shift()?.results ?? []) as unknown as PayeeRow[] : undefined;
      const annotationRows = options.annotations === true ? (rest.shift()?.results ?? []) as unknown as AnnotationRow[] : undefined;

      const sealedDirectory = (directoryRows?.results[0] as { value?: string } | undefined)?.value;
      const directory = sealedDirectory === undefined ? undefined : await this.openJson<Directory>(sealedDirectory, DIRECTORY_AAD);
      const [categories, samePayees] = await Promise.all([
        categoryRows === undefined ? undefined : this.openCategories(...categoryRows),
        samePayeeRows === undefined ? undefined : this.openPayeeRows("same_payees", samePayeeRows),
      ]);
      const view: StoredView = {
        directory, coverage: new Map(), transactions: new Map(), rowKeys: new Map(), balances: new Map(),
        ...(categories === undefined ? {} : { categories }), ...(samePayees === undefined ? {} : { samePayees }),
        ...(annotationRows === undefined ? {} : { annotations: new Map(), unattachedAnnotations: [] }),
      };
      if (directory === undefined) return view;

      // The database knows accounts only by an HMAC of their storage ID.
      const storageIdOfColumn = await this.storageIdsByColumn(directory.accounts.map(({ storageId }) => storageId));
      const names = await this.openAccountNames((nameRows?.results ?? []) as unknown as AccountNameRow[], storageIdOfColumn);
      if (names.size > 0) {
        view.directory = {
          ...directory,
          accounts: directory.accounts.map((entry) => {
            const nickname = names.get(entry.storageId);
            return nickname === undefined ? entry : { ...entry, account: { ...entry.account, nickname } };
          }),
        };
      }
      const kept = new Set(directory.accounts
        .filter(({ account }) => options.accountId === undefined || account.accountId === options.accountId)
        .map(({ storageId }) => storageId));
      const wanted = (column: string): string | undefined => {
        const storageId = storageIdOfColumn.get(column);
        return storageId !== undefined && kept.has(storageId) ? storageId : undefined;
      };
      for (const row of (coverageRows?.results ?? []) as unknown as CoverageRow[]) {
        const storageId = storageIdOfColumn.get(row.account_id);
        if (storageId !== undefined) view.coverage.set(storageId, toCoverage(row));
      }
      await Promise.all([
        ...transactionRows.map(async (row) => {
          const storageId = wanted(row.account_id);
          if (storageId === undefined) return;
          const transaction = await this.openJson<Transaction>(row.sealed, transactionAad(row.account_id, row.row_key));
          appendTo(view.transactions, storageId, transaction);
          view.rowKeys.set(transaction, row.row_key);
        }),
        ...balanceRows.map(async (row) => {
          const storageId = wanted(row.account_id);
          if (storageId === undefined) return;
          view.balances.set(storageId, {
            date: row.snapshot_date,
            takenAt: row.taken_at,
            balances: await this.openJson<Balance[]>(row.sealed, balanceAad(row.account_id, row.snapshot_date)),
          });
        }),
        ...(annotationRows ?? []).map(async (row) => {
          const storageId = wanted(row.account_id);
          if (storageId === undefined) return;
          const annotation = await this.openAnnotation(row.account_id, row.row_key, row.sealed, row.decided_at);
          if (annotation === undefined) return;
          if (row.attached === 1) view.annotations!.set(row.row_key, annotation);
          else view.unattachedAnnotations!.push({ storageId, rowKey: row.row_key, annotation });
        }),
      ]);
      return view;
    });
  }

  /**
   * Sets the owner's name for an account, or with null clears it. Filed under the account's
   * storage ID, so it follows the account across reconnects.
   */
  saveAccountName(storageId: string, name: string | null, now: number): Promise<void> {
    return this.query(async () => {
      const column = await this.column(storageId);
      await this.commit([name === null
        ? this.db.prepare("DELETE FROM account_names WHERE account_id = ?1").bind(column)
        : this.db.prepare(
          `INSERT INTO account_names (account_id, sealed, decided_at) VALUES (?1, ?2, ?3)
           ON CONFLICT (account_id) DO UPDATE SET sealed = excluded.sealed, decided_at = excluded.decided_at`,
        ).bind(column, await this.sealJson({ name } satisfies StoredAccountName, accountNameAad(column)), now)]);
    });
  }

  /**
   * The names of listed accounts, by storage ID. A name that cannot be read is logged and left
   * out, as payee decisions are: the account then shows the bank's own label.
   */
  private async openAccountNames(rows: readonly AccountNameRow[], storageIdOfColumn: ReadonlyMap<string, string>): Promise<Map<string, string>> {
    const names = new Map<string, string>();
    await Promise.all(rows.map(async (row) => {
      const storageId = storageIdOfColumn.get(row.account_id);
      if (storageId === undefined) return;
      try {
        const { name } = await this.openJson<StoredAccountName>(row.sealed, accountNameAad(row.account_id));
        if (typeof name === "string" && name !== "") names.set(storageId, name);
      } catch (error) {
        console.warn(JSON.stringify({ message: "Account name unreadable", errorType: describeError(error).errorType }));
      }
    }));
    return names;
  }

  /** Every payee's stored category in one list (out: spending, in: income), keyed by payee key. */
  payeeCategories<D extends CategoryDirection>(direction: D): Promise<Map<string, PayeeCategory<CategoryOf[D]>>> {
    return this.allPayeeRows(CATEGORY_TABLES[direction]) as Promise<Map<string, PayeeCategory<CategoryOf[D]>>>;
  }

  /** One payee's stored category in one list, if any. */
  payeeCategory<D extends CategoryDirection>(direction: D, payeeKey: string): Promise<PayeeCategory<CategoryOf[D]> | undefined> {
    return this.payeeRow(CATEGORY_TABLES[direction], payeeKey) as Promise<PayeeCategory<CategoryOf[D]> | undefined>;
  }

  /**
   * Saves decisions, replacing an earlier one for the same payee but never a later one: a
   * category run that started before the owner set a payee's category cannot overwrite it.
   */
  savePayeeCategories<D extends CategoryDirection>(direction: D, entries: ReadonlyArray<PayeeCategory<CategoryOf[D]>>): Promise<void> {
    // The table is picked by direction, which TypeScript cannot follow to its row type.
    return this.savePayeeRows(CATEGORY_TABLES[direction], entries as ReadonlyArray<PayeeTables[(typeof CATEGORY_TABLES)[D]]>);
  }

  /** Forgets payees' categories in one list, so the next sync asks the model again. */
  removePayeeCategories(direction: CategoryDirection, payeeKeys: readonly string[]): Promise<void> {
    return this.removePayeeRows(CATEGORY_TABLES[direction], payeeKeys);
  }

  /** Saves same-payee decisions, never over a later one (as savePayeeCategories). */
  saveSamePayees(entries: readonly SamePayee[]): Promise<void> {
    return this.savePayeeRows("same_payees", entries);
  }

  /**
   * Forgets payees' same-payee decisions (stale model answers), in one write. Only decisions
   * made no later than `decidedBefore`, so a decision the owner made since the caller read
   * them is kept.
   */
  removeSamePayees(payeeKeys: readonly string[], decidedBefore: number): Promise<void> {
    return this.removePayeeRows("same_payees", payeeKeys, decidedBefore);
  }

  /** Every same-payee decision, as stored, keyed by the payee it is about. */
  samePayees(): Promise<Map<string, SamePayee>> {
    return this.allPayeeRows("same_payees");
  }

  /** Every card payee's merchant name, as the model read it. */
  merchantNames(): Promise<Map<string, MerchantName>> {
    return this.allPayeeRows("merchant_names");
  }

  /** Saves merchant names, never over a later one (as savePayeeCategories). */
  saveMerchantNames(entries: readonly MerchantName[]): Promise<void> {
    return this.savePayeeRows("merchant_names", entries);
  }

  private payeeRow<T extends PayeeTable>(table: T, payeeKey: string): Promise<PayeeTables[T] | undefined> {
    return this.query(async () => {
      const hash = await this.payeeHash(payeeKey);
      const row = await this.db.prepare(`SELECT payee_hash, sealed FROM ${table} WHERE payee_hash = ?`).bind(hash).first<PayeeRow>();
      return row === null ? undefined : this.openPayeeRow(table, row);
    });
  }

  private allPayeeRows<T extends PayeeTable>(table: T): Promise<Map<string, PayeeTables[T]>> {
    return this.query(async () => this.openPayeeRows(table, (await this.payeeRows(table).all<PayeeRow>()).results));
  }

  private payeeRows(table: PayeeTable): D1PreparedStatement {
    return this.db.prepare(`SELECT payee_hash, sealed FROM ${table}`);
  }

  private savePayeeRows<T extends PayeeTable>(table: T, entries: ReadonlyArray<PayeeTables[T]>): Promise<void> {
    return this.query(async () => {
      const statements = await Promise.all(entries.map(async (entry) => {
        const hash = await this.payeeHash(entry.payeeKey);
        return this.db
          .prepare(
            `INSERT INTO ${table} (payee_hash, sealed, decided_at) VALUES (?1, ?2, ?3)
             ON CONFLICT (payee_hash) DO UPDATE SET sealed = excluded.sealed, decided_at = excluded.decided_at
             WHERE excluded.decided_at >= ${table}.decided_at`,
          )
          .bind(hash, await this.sealJson(entry, payeeRowAad(table, hash)), entry.decidedAt);
      }));
      await this.commit(statements);
    });
  }

  private removePayeeRows(table: PayeeTable, payeeKeys: readonly string[], decidedBefore = Number.MAX_SAFE_INTEGER): Promise<void> {
    return this.query(async () => {
      await this.commit(await Promise.all(payeeKeys.map(async (payeeKey) =>
        this.db.prepare(`DELETE FROM ${table} WHERE payee_hash = ?1 AND decided_at <= ?2`).bind(await this.payeeHash(payeeKey), decidedBefore))));
    });
  }

  private payeeHash(payeeKey: string): Promise<string> {
    return this.crypto.rowKey(`payee\u0000${payeeKey}`);
  }

  /**
   * Payee decisions dropped as unreadable since this store was opened (openPayeeRow). One is a
   * bad row; a whole table is a schema or key change that would have the model decide again
   * over the owner's own answers, so categorisePayees reports it and the sync alerts.
   */
  get unreadablePayeeRows(): number {
    return this.droppedPayeeRows;
  }

  private droppedPayeeRows = 0;

  /** Both category lists, opened from their rows (spending first). */
  private async openCategories(spending: readonly PayeeRow[], income: readonly PayeeRow[]): Promise<CategoryDecisions> {
    const [out, into] = await Promise.all([this.openPayeeRows(CATEGORY_TABLES.out, spending), this.openPayeeRows(CATEGORY_TABLES.in, income)]);
    return { out, in: into };
  }

  private async openPayeeRows<T extends PayeeTable>(table: T, rows: readonly PayeeRow[]): Promise<Map<string, PayeeTables[T]>> {
    const entries = await Promise.all(rows.map((row) => this.openPayeeRow(table, row)));
    const dropped = entries.filter((entry) => entry === undefined).length;
    if (dropped > 0) {
      this.droppedPayeeRows += dropped;
      console.error(JSON.stringify({ message: "Payee decisions left out", table, dropped, rows: rows.length }));
    }
    return new Map(entries.flatMap((entry) => entry === undefined ? [] : [[entry.payeeKey, entry]]));
  }

  /**
   * One stored decision, or undefined when it cannot be read or no longer fits its schema:
   * decisions are a convenience, so one bad row is logged and left out, never an error for
   * every analysis. The payee then counts as undecided and is decided again.
   */
  private async openPayeeRow<T extends PayeeTable>(table: T, row: PayeeRow): Promise<PayeeTables[T] | undefined> {
    const context = { table, payeeHash: row.payee_hash };
    return await this.openChecked(row.sealed, payeeRowAad(table, row.payee_hash), PAYEE_SCHEMAS[table], "Payee decision", context) as PayeeTables[T] | undefined;
  }

  /**
   * A sealed value that fits `schema`, or undefined when it cannot be opened or no longer fits:
   * logged as `what`, with `context`, and left to the caller to skip.
   */
  private async openChecked<S extends z.ZodType>(
    sealed: string, aad: string, schema: S, what: string, context: Record<string, unknown> = {},
  ): Promise<z.output<S> | undefined> {
    let value: unknown;
    try {
      value = await this.openJson<unknown>(sealed, aad);
    } catch (error) {
      console.warn(JSON.stringify({ message: `${what} unreadable`, ...context, errorType: describeError(error).errorType }));
      return undefined;
    }
    const parsed = schema.safeParse(value);
    if (parsed.success) return parsed.data;
    console.warn(JSON.stringify({ message: `${what} does not fit its schema`, ...context,
      issues: parsed.error.issues.map(({ path, code }) => `${path.join(".")}: ${code}`) }));
    return undefined;
  }

  /**
   * Takes the one sync slot for `holder` until `now + ttlMs`. True when `holder` has it:
   * free, expired (a run that died) or already its own (a retried Workflow step).
   */
  acquireSyncLock(holder: string, now: number, ttlMs: number): Promise<boolean> {
    return this.query(async () => {
      const row = await this.db
        .prepare(
          `INSERT INTO sync_lock (id, holder, expires_at) VALUES (1, ?1, ?2)
           ON CONFLICT (id) DO UPDATE SET holder = excluded.holder, expires_at = excluded.expires_at
           WHERE sync_lock.expires_at < ?3 OR sync_lock.holder = ?1
           RETURNING holder`,
        )
        .bind(holder, now + ttlMs, now)
        .first<{ holder: string }>();
      return row?.holder === holder;
    });
  }

  releaseSyncLock(holder: string): Promise<void> {
    return this.query(async () => {
      await this.db.prepare("DELETE FROM sync_lock WHERE holder = ?").bind(holder).run();
    });
  }

  /** The key that signs the MCP server's requestState (StoreCrypto.requestStateKey). */
  requestStateKey(): Promise<Uint8Array<ArrayBuffer>> {
    return this.crypto.requestStateKey();
  }

  /**
   * Seals a value for one Workflow instance (its parameters or a step result, which
   * Cloudflare keeps with the instance): only this key opens it, and only for that instance.
   */
  async sealFor(instanceId: string, purpose: string, value: unknown): Promise<string> {
    return this.sealJson(value, instanceAad(instanceId, purpose));
  }

  async openFor<T>(instanceId: string, purpose: string, sealed: string): Promise<T> {
    return this.openJson<T>(sealed, instanceAad(instanceId, purpose));
  }

  /**
   * Changes whenever anything a read answers from does: every such write goes through commit.
   * Undefined before the first write. Not secret: a random value, no content.
   */
  dataVersion(): Promise<string | undefined> {
    return this.query(async () => (await this.meta(DATA_VERSION_NAME).first<{ value: string }>())?.value);
  }

  /**
   * Runs a write that changes what reads answer, as one transaction with a new data version,
   * so a client holding the old one reads again. Nothing to write: nothing changes.
   */
  private async commit(statements: readonly D1PreparedStatement[]): Promise<void> {
    if (statements.length === 0) return;
    await this.db.batch([
      ...statements,
      this.setMeta(DATA_VERSION_NAME, crypto.randomUUID()),
    ]);
  }

  /** Sealed whole: account names, holders and bank names are never readable in D1. */
  saveDirectory(directory: Directory): Promise<void> {
    return this.query(async () => {
      await this.commit([this.setMeta(DIRECTORY_NAME, await this.sealJson(directory, DIRECTORY_AAD))]);
    });
  }

  /**
   * Deletes the transactions, coverage, balances, learned allowance, owner's name and owner's
   * transaction records of every account not in `storageIds` (the account list a sync just
   * saved). Payee categories are not per account, so they stay. Returns how many accounts' history went.
   */
  deleteHistoryExcept(storageIds: readonly string[]): Promise<number> {
    return this.query(async () => {
      const keep = JSON.stringify(await Promise.all(storageIds.map((id) => this.column(id))));
      const outside = "account_id NOT IN (SELECT value FROM json_each(?))";
      const { results } = await this.db.prepare(
        `SELECT account_id FROM account_coverage WHERE ${outside}
         UNION SELECT DISTINCT account_id FROM stored_transactions WHERE ${outside}
         UNION SELECT DISTINCT account_id FROM balance_snapshots WHERE ${outside}`,
      ).bind(keep, keep, keep).all<{ account_id: string }>();
      await this.commit(["stored_transactions", "account_coverage", "balance_snapshots", "account_access", "account_names", "transaction_annotations"]
        .map((table) => this.db.prepare(`DELETE FROM ${table} WHERE ${outside}`).bind(keep)));
      return results.length;
    });
  }

  /**
   * The account list as the sync saved it, without the owner's names: for the sync, which
   * rewrites it. Everything else reads view(), which adds them. Undefined until the first sync.
   */
  directory(): Promise<Directory | undefined> {
    return this.query(async () => {
      const row = await this.meta(DIRECTORY_NAME).first<{ value: string }>();
      return row === null ? undefined : this.openJson<Directory>(row.value, DIRECTORY_AAD);
    });
  }

  recordRun(run: SyncRun): Promise<void> {
    return this.query(async () => {
      await this.db.batch([
        this.db
          .prepare(
            `INSERT OR REPLACE INTO sync_runs
               (started_at, finished_at, trigger, accounts_synced, accounts_failed, accounts_deferred, transactions_saved, error_codes)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .bind(run.startedAt, run.finishedAt, run.trigger, run.accountsSynced, run.accountsFailed, run.accountsDeferred,
            run.transactionsSaved, JSON.stringify(run.errorCodes)),
        this.db
          .prepare(`DELETE FROM sync_runs WHERE started_at NOT IN (SELECT started_at FROM sync_runs ORDER BY started_at DESC LIMIT ?)`)
          .bind(KEPT_SYNC_RUNS),
      ]);
    });
  }

  lastRun(): Promise<SyncRun | undefined> {
    return this.query(async () => {
      const row = await this.db
        .prepare("SELECT * FROM sync_runs ORDER BY started_at DESC LIMIT 1")
        .first<{ started_at: number; finished_at: number; trigger: SyncRun["trigger"]; accounts_synced: number;
          accounts_failed: number; accounts_deferred: number; transactions_saved: number; error_codes: string }>();
      if (row === null) return undefined;
      return {
        startedAt: row.started_at,
        finishedAt: row.finished_at,
        trigger: row.trigger,
        accountsSynced: row.accounts_synced,
        accountsFailed: row.accounts_failed,
        accountsDeferred: row.accounts_deferred,
        transactionsSaved: row.transactions_saved,
        errorCodes: JSON.parse(row.error_codes) as string[],
      };
    });
  }
}

/**
 * What identifies a transaction across reads. The bank's entry reference when it gives
 * one; otherwise the transaction's own fields. Status is left out so a pending payment
 * and its booked version can meet. Two identical payments on one day are told apart by
 * their order within the read (the occurrence number added in rowKeys).
 */
function identityMaterial(transaction: Transaction): string {
  if (transaction.reference !== undefined) return `ref\u0000${transaction.reference}`;
  return `fields\u0000${JSON.stringify([
    transaction.amount,
    transaction.currency,
    transaction.direction,
    transaction.transactionDate ?? "",
    transaction.bookingDate ?? "",
    transaction.valueDate ?? "",
    transaction.counterparty ?? "",
    transaction.description ?? "",
    transaction.paymentReference ?? "",
  ])}`;
}

interface AnnotationRow {
  account_id: string;
  row_key: string;
  sealed: string;
  decided_at: number;
  attached: number;
}

/** An account's record as a save reads it (annotationRecords). */
interface AnnotationRecord {
  row_key: string;
  sealed: string;
  decided_at: number;
  status: string | null;
  replaced: number;
}

function annotationAad(column: string, rowKey: string): string {
  return `transaction_annotations\u0000${column}\u0000${rowKey}`;
}

interface AccountNameRow {
  account_id: string;
  sealed: string;
}

interface StoredAccountName {
  name: string;
}

function accountNameAad(column: string): string {
  return `account_names\u0000${column}`;
}

/** The tables of per-payee decisions, each row sealed whole and keyed by an HMAC of the payee key. */
interface PayeeTables {
  payee_categories: PayeeCategory;
  payee_income_categories: IncomeDecision;
  same_payees: SamePayee;
  merchant_names: MerchantName;
}
type PayeeTable = keyof PayeeTables;

/** The table each category list is stored in. */
const CATEGORY_TABLES = { out: "payee_categories", in: "payee_income_categories" } as const satisfies { [D in CategoryDirection]: PayeeTable };
interface PayeeRow {
  payee_hash: string;
  sealed: string;
}
const PAYEE_SCHEMAS = {
  payee_categories: payeeCategorySchema, payee_income_categories: payeeIncomeCategorySchema,
  same_payees: samePayeeSchema, merchant_names: merchantNameSchema,
} as const satisfies { [T in PayeeTable]: z.ZodType<PayeeTables[T]> };

function payeeRowAad(table: PayeeTable, payeeHash: string): string {
  return `${table}\u0000${payeeHash}`;
}

function transactionAad(accountId: string, rowKey: string): string {
  return `stored_transactions\u0000${accountId}\u0000${rowKey}`;
}

function balanceAad(accountId: string, snapshotDate: string): string {
  return `balance_snapshots\u0000${accountId}\u0000${snapshotDate}`;
}

function instanceAad(instanceId: string, purpose: string): string {
  return `workflow\u0000${instanceId}\u0000${purpose}`;
}
