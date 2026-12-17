// What the MCP tools read: the stored copy, and only it. The banks are read by the sync
// alone (sync-workflow.ts), so every answer is as of the last sync. An account the sync has
// not read yet is reported as not_synced; it is never read live in its place. Each call is
// one D1 round trip (TransactionStore.view). analyzed() is the one place stored payee
// categories and same-payee decisions meet the transactions: callers get them already applied.
// It analyses every account's whole stored history in one pass, whatever is asked, and only then
// keeps the account and range asked for: a transaction is labelled the same in every answer.
// The raw decisions come back too, for the category tools and the model, which need more than
// the label.
import { transactionDates, type AccountReadError, type AccountSummary, type Balance, type ConnectionStatus, type Transaction } from "../finance";
import {
  mergedDecisions, type CategoryDecisions, type CategoryDirection, type CategoryOf, type IncomeCategory, type OwnerCategory, type SpendingCategory,
} from "../analysis/categories";
import { SamePayees, type OwnerSamePayee } from "../analysis/same-payees";
import { analyzeTransactions, leftOut, type AnalyzedTransaction } from "../analysis/classify";
import type { DateRange } from "../analysis/periods";
import { PublicError } from "../errors";
import { accountReadError, unknownAccount } from "../providers/shared";
import type { Annotation } from "./annotations";
import { sendCategoryFeedback, type DecisionModel } from "./decision-model";
import { describeError, StoreUnavailableError, type StoreFailure } from "./errors";
import type { Directory, DirectoryEntry, StoredView, TransactionStore } from "./transaction-store";

/** One account or every account's transactions in a range, and how far they can be trusted. */
export interface StoredHistory {
  /** Every account, read or not: names and types label transfers between them. */
  accounts: AccountSummary[];
  /** Transactions with any date in the range, or none at all; in no particular order. */
  transactions: Transaction[];
  /** Requested accounts the sync has not read yet; their transactions are missing. */
  unsynced: AccountReadError[];
  /** The latest date from which every requested account is stored; earlier days are unknown for some. */
  knownFrom?: string;
  /** Each requested synced account's ID and the date it is stored from. */
  storedFrom: ReadonlyMap<string, string>;
  /** When the oldest data in this answer was synced (ISO 8601). */
  dataAsOf?: string;
  /** Every same-payee decision, read: resolve(payeeOf(transaction)) is the payee the analysis uses. */
  samePayees: SamePayees;
  /** Every stored category decision, spending and income, as stored: decided() gives what applies. */
  categories: CategoryDecisions;
  /**
   * Each transaction's id: opaque (the start of a keyed hash of its account and bank identity), and
   * the same in every read while the bank describes it the same way. A pending payment can get a
   * new one once booked. Kept beside the transactions, so answers that spread them never carry it
   * by accident.
   */
  ids: ReadonlyMap<Transaction, string>;
  /** The owner's records on transactions (a note), beside them like ids. Analysed items carry the note too. */
  annotations: ReadonlyMap<Transaction, Annotation>;
}

/**
 * How much of a row key (43 characters) is a transaction's id: 96 bits, too many for two of one
 * owner's transactions to share by chance, in well under half the characters a model reads.
 */
export const TRANSACTION_ID_LENGTH = 16;

function transactionId(rowKey: string): string {
  return rowKey.slice(0, TRANSACTION_ID_LENGTH);
}

/** A note of the owner's, with the transaction it is on, or the copy kept of it once the bank no longer returns it. */
export interface OwnerNote {
  /** The transaction's id, or the id it had: clears the note with setTransactionNote. */
  id: string;
  note: string;
  decidedAt: number;
  /** Under the account's ID today. */
  transaction: Transaction;
  /** False when the bank no longer returns the transaction and no single transaction is clearly it. */
  attached: boolean;
}

/** The history analysed: kinds, payees, the stored categories and same-payee decisions applied. */
export interface AnalyzedHistory extends StoredHistory {
  /** The requested accounts' analysed transactions with any date in the range, oldest first. */
  analyzed: AnalyzedTransaction[];
  /** Left out of the analysis: no usable date, or a status the provider did not name. */
  skipped: { missingDate: number; unknownStatus: number };
}

export interface FinanceData {
  accounts(): Promise<{ accounts: AccountSummary[]; connections: ConnectionStatus[]; dataAsOf: string }>;
  balances(accountId?: string): Promise<{ balances: Balance[]; errors: AccountReadError[]; dataAsOf?: string }>;
  /**
   * The history with every transaction analysed and categorised, in one read. The analysis sees
   * every account's whole stored history; the answer keeps `accountId`'s transactions (or all)
   * with any date in `range`.
   */
  analyzed(range: DateRange, accountId?: string): Promise<AnalyzedHistory>;
  /**
   * Sets the owner's own category for a payee, or with null hands it back to the model: its
   * spending category (out), or its income category (in). A name decided to be another payee
   * counts under that one, so that one's category is set: the returned key.
   */
  setCategory(payeeKey: string, category: CategoryChange): Promise<string>;
  /** Saves the owner's own answer on whether a payee is another under a different name. */
  setSamePayee(entry: OwnerSamePayee): Promise<void>;
  /** Names an account as the owner calls it, or with null gives it back the bank's label. */
  setAccountName(accountId: string, name: string | null): Promise<void>;
  /**
   * Sets the owner's note on a transaction (by its id), or with null clears it, also on a note
   * whose transaction is gone. Returns the note as saved. Refuses an id no account holds.
   */
  setTransactionNote(id: string, note: string | null): Promise<string | null>;
  /** Every note of the owner's, newest first, and when the stored data was synced. */
  notes(): Promise<{ notes: OwnerNote[]; dataAsOf: string }>;
  /** Changes whenever stored data does; undefined before anything is stored. */
  version(): Promise<string | undefined>;
}

function notSynced(): PublicError {
  return new PublicError(
    "This account has not been synced yet, so it has no stored data. Press Sync now on /setup, or wait for the next scheduled sync.",
    "not_synced",
  );
}

/** Stands in for the stored history when it cannot be used: every read fails with that reason. */
export function unavailableData(failure: StoreFailure): FinanceData {
  const refuse = () => Promise.reject(new StoreUnavailableError(failure));
  return {
    accounts: refuse, balances: refuse, analyzed: refuse, setCategory: refuse, setSamePayee: refuse, setAccountName: refuse,
    setTransactionNote: refuse, notes: refuse, version: refuse,
  };
}

/** `ai`, when given, receives the owner's corrections as feedback on the model's answers. */
export function storedData(store: TransactionStore, ai?: DecisionModel): FinanceData {
  return {
    async accounts() {
      // A view, not the bare directory: it carries the owner's account names.
      const directory = required((await store.view()).directory);
      return {
        accounts: directory.accounts.map(({ account }) => account),
        connections: directory.connections,
        dataAsOf: new Date(directory.savedAt).toISOString(),
      };
    },

    async balances(accountId) {
      const view = await store.view({ balances: true, ...(accountId === undefined ? {} : { accountId }) });
      const balances: Balance[] = [];
      const errors: AccountReadError[] = [];
      const readAt: number[] = [];
      for (const { storageId, account } of requested(view, accountId)) {
        const latest = view.balances.get(storageId);
        if (latest === undefined) {
          if (accountId !== undefined) throw notSynced();
          errors.push(accountReadError(account, notSynced()));
          continue;
        }
        readAt.push(latest.takenAt);
        balances.push(...latest.balances.map((balance) => ({
          ...balance,
          accountId: account.accountId,
          ...(account.nickname === undefined ? {} : { nickname: account.nickname }),
        })));
      }
      return { balances, errors, ...asOf(readAt) };
    },

    async analyzed(range, accountId) {
      // Every account's whole history, so a label never depends on the range or account asked.
      const view = await store.view({ transactions: true, categories: true, samePayees: true, annotations: true });
      // Refuses an unknown or unsynced account, and gives the asked accounts' coverage.
      const coverage = coverageOf(view, accountId);
      const whole = rowsOf(view);
      const { analyzed } = analyzeTransactions(whole.transactions, coverage.accounts, coverage.categories, coverage.samePayees);
      for (const item of analyzed) {
        const note = whole.annotations.get(item.transaction)?.note;
        if (note !== undefined) item.note = note;
      }
      // The very objects the analysis labelled, so callers can look a transaction's label up.
      const wanted = (transaction: Transaction) =>
        (accountId === undefined || transaction.accountId === accountId) && touchesRange(transaction, range);
      const transactions = whole.transactions.filter(wanted);
      return {
        ...coverage,
        transactions,
        ids: whole.ids,
        annotations: whole.annotations,
        analyzed: analyzed.filter(({ transaction }) => wanted(transaction)),
        skipped: skippedAmong(transactions),
      };
    },

    async setCategory(name, change) {
      // The analysis reads the category of the payee a name counts under; a name's own is only
      // carried to it when the payee has none of the owner's (mergedDecisions).
      const samePayees = new SamePayees(await store.samePayees());
      const payeeKey = samePayees.headOf(name);
      if (change.category === null) {
        await store.removePayeeCategories(change.direction, [payeeKey, ...samePayees.aliasesOf(payeeKey).map((alias) => alias.payeeKey)]);
      } else if (change.direction === "out") {
        await saveOwnerCategory(store, ai, "out", payeeKey, change.category);
      } else {
        await saveOwnerCategory(store, ai, "in", payeeKey, change.category);
      }
      return payeeKey;
    },

    async setSamePayee(entry) {
      await store.saveSamePayees([entry]);
    },

    async setAccountName(accountId, name) {
      const [entry] = requested(await store.view(), accountId);
      await store.saveAccountName(entry!.storageId, name, Date.now());
    },

    async setTransactionNote(id, note) {
      const directory = required((await store.view()).directory);
      const row = await store.findRow(id, directory.accounts.map(({ storageId }) => storageId));
      if (row === undefined) throw unknownTransaction();
      const saved = await store.saveAnnotation(row.storageId, row.rowKey, { note }, Date.now());
      if (!saved.found) throw unknownTransaction();
      return saved.annotation?.note ?? null;
    },

    async notes() {
      const view = await store.view({ transactions: true, annotations: true });
      const directory = required(view.directory);
      const accountIdOf = new Map(directory.accounts.map(({ storageId, account }) => [storageId, account.accountId]));
      const whole = rowsOf(view);
      const notes: OwnerNote[] = [];
      for (const [transaction, annotation] of whole.annotations) {
        if (annotation.note === undefined) continue;
        notes.push({ id: whole.ids.get(transaction)!, note: annotation.note, decidedAt: annotation.decidedAt, transaction, attached: true });
      }
      for (const { storageId, rowKey, annotation } of asked(view.unattachedAnnotations, "annotations")) {
        if (annotation.note === undefined) continue;
        notes.push({
          id: transactionId(rowKey), note: annotation.note, decidedAt: annotation.decidedAt,
          transaction: { ...annotation.transaction, accountId: accountIdOf.get(storageId)! }, attached: false,
        });
      }
      notes.sort((left, right) => right.decidedAt - left.decidedAt);
      return { notes, dataAsOf: new Date(directory.savedAt).toISOString() };
    },

    version: () => store.dataVersion(),
  };
}

function unknownTransaction(): PublicError {
  return new PublicError(
    "No transaction has this id. An id changes when the bank replaces a transaction (a pending payment booked, a corrected entry): find it again with finance_search_transactions or finance_list_transactions.",
    "unknown_transaction",
  );
}

/** A change to one of a payee's two categories: null hands it back to the model. */
export type CategoryChange =
  | { direction: "out"; category: SpendingCategory | null }
  | { direction: "in"; category: IncomeCategory | null };

/** Saves the owner's category in one of the payee's lists, and tells the gateway whether the model had it right. */
async function saveOwnerCategory<D extends CategoryDirection>(
  store: TransactionStore,
  ai: DecisionModel | undefined,
  direction: D,
  payeeKey: string,
  category: CategoryOf[D],
): Promise<void> {
  const previous = await previousDecision(store.payeeCategory(direction, payeeKey));
  // Search results are kept, so handing the payee back to the model later needs no new search.
  const entry: OwnerCategory<CategoryOf[D]> = {
    payeeKey, category, source: "you", decidedAt: Date.now(), ...(previous?.web === undefined ? {} : { web: previous.web }),
  };
  await store.savePayeeCategories(direction, [entry]);
  await sendCategoryFeedback(ai, previous, category);
}

/**
 * The payee's earlier decision, for feedback and its search results. Only a convenience: when
 * it cannot be read, the owner's change is saved anyway, without them.
 */
async function previousDecision<T>(read: Promise<T | undefined>): Promise<T | undefined> {
  try {
    return await read;
  } catch (error) {
    console.warn(JSON.stringify({ message: "Previous payee category unreadable", ...describeError(error) }));
    return undefined;
  }
}

/** The requested accounts' transactions in the range, and how far they can be trusted. */
/** Everything about the requested accounts but their transactions; refuses an unknown or unsynced one. */
function coverageOf(view: StoredView, accountId: string | undefined): Omit<StoredHistory, "transactions" | "ids" | "annotations"> {
  const unsynced: AccountReadError[] = [];
  const storedFrom = new Map<string, string>();
  const syncedAt: number[] = [];
  for (const { storageId, account } of requested(view, accountId)) {
    const coverage = view.coverage.get(storageId);
    if (coverage === undefined) {
      if (accountId !== undefined) throw notSynced();
      unsynced.push(accountReadError(account, notSynced()));
      continue;
    }
    storedFrom.set(account.accountId, coverage.from);
    syncedAt.push(coverage.syncedAt);
  }
  const knownFrom = [...storedFrom.values()].sort().at(-1);
  const samePayees = new SamePayees(asked(view.samePayees, "samePayees"));
  return {
    accounts: required(view.directory).accounts.map(({ account }) => account),
    unsynced,
    storedFrom,
    samePayees,
    categories: mergedDecisions(asked(view.categories, "categories"), samePayees),
    ...(knownFrom === undefined ? {} : { knownFrom }),
    ...asOf(syncedAt),
  };
}

/** Every synced account's stored transactions, each under the account's ID today. */
function rowsOf(view: StoredView): Pick<StoredHistory, "transactions" | "ids" | "annotations"> {
  const transactions: Transaction[] = [];
  const ids = new Map<Transaction, string>();
  const annotations = new Map<Transaction, Annotation>();
  const records = asked(view.annotations, "annotations");
  for (const { storageId, account } of required(view.directory).accounts) {
    if (!view.coverage.has(storageId)) continue;
    // Rows stored under an earlier consent carry its account ID; report today's.
    for (const stored of view.transactions.get(storageId) ?? []) {
      const transaction = { ...stored, accountId: account.accountId };
      transactions.push(transaction);
      const rowKey = view.rowKeys.get(stored);
      if (rowKey === undefined) continue;
      ids.set(transaction, transactionId(rowKey));
      const annotation = records.get(rowKey);
      if (annotation !== undefined) annotations.set(transaction, annotation);
    }
  }
  return { transactions, ids, annotations };
}

/** Every date: the analysis reads all that is stored. */
export const WHOLE_HISTORY: DateRange = { dateFrom: "0000-01-01", dateTo: "9999-12-31" };

/** The records among `transactions` the analysis had to leave out, as analyzeTransactions counts them. */
function skippedAmong(transactions: readonly Transaction[]): AnalyzedHistory["skipped"] {
  const skipped = { missingDate: 0, unknownStatus: 0 };
  for (const transaction of transactions) {
    const left = leftOut(transaction);
    if (left === "missingDate" || left === "unknownStatus") skipped[left] += 1;
  }
  return skipped;
}

/** Decisions the view was asked for: a read that forgot to ask would count every payee as undecided. */
function asked<T>(decisions: T | undefined, name: string): T {
  if (decisions === undefined) throw new Error(`The stored view was read without ${name}`);
  return decisions;
}

function required(directory: Directory | undefined): Directory {
  if (directory === undefined) {
    throw new PublicError("No sync has run yet, so there is no stored data. Press Sync now on /setup.", "not_synced");
  }
  return directory;
}

/** The accounts a call is about: one (which must exist) or all of them. */
function requested(view: StoredView, accountId: string | undefined): DirectoryEntry[] {
  const { accounts } = required(view.directory);
  if (accountId === undefined) return accounts;
  const entry = accounts.find(({ account }) => account.accountId === accountId);
  if (entry === undefined) throw unknownAccount();
  return [entry];
}

function asOf(times: number[]): { dataAsOf?: string } {
  return times.length === 0 ? {} : { dataAsOf: new Date(Math.min(...times)).toISOString() };
}

/**
 * True when any of the transaction's dates falls in the range, or it has none: a card
 * payment made on the 31st and booked on the 2nd belongs to both months' reads, and the
 * analysis picks the date that counts.
 */
export function touchesRange(transaction: Transaction, range: DateRange): boolean {
  const dates = transactionDates(transaction);
  return dates.length === 0 || dates.some((date) => date >= range.dateFrom && date <= range.dateTo);
}
