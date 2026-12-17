// Copies bank data into the TransactionStore. This is the only place the Worker reads the
// banks: the MCP tools answer from the store alone. Run by the sync Workflow on its schedule
// (no owner present, so banks count it against their 4 unattended reads a day) and by
// "Sync now" on /setup (the owner is present, so it carries their PSU context).
//
// A sync runs per provider: each lists its accounts once, syncs its banks (in parallel, the
// accounts of one bank in order) and reads its connection states. finishSync then merges the
// providers' results into the account list the tools show, and deletes the stored history
// of every account no longer on it: removing a bank removes its history, while reconnecting
// keeps it (the new consent files the same accounts under the same stable IDs).
import { PublicError } from "../errors";
import { transactionDates, type AccountSummary, type Balance, type ConnectionStatus, type Transaction, type TransactionPage } from "../finance";
import { addDays, earlierDate, laterDate } from "../lib/dates";
import type { PsuContext } from "../lib/psu";
import { groupBy } from "../lib/collections";
import { isBankRateLimit, publicErrorFields, SHARED_HISTORY_DAYS } from "../providers/shared";
import type { BankProvider, FinanceReader } from "../providers/types";
import { isStoreUnavailable } from "./errors";
import { DEFAULT_RUNS_PER_DAY, type DirectoryEntry, type SyncRun, type TransactionStore } from "./transaction-store";

/** Each sync re-reads this many days, so late bookings and pending changes are caught. */
export const SYNC_OVERLAP_DAYS = 14;
/**
 * How far back a full read asks, longest first, from a provider that cannot find the earliest
 * shared day itself (or when its read of it failed). Some banks refuse any start date beyond
 * what the consent allows (Enable Banking: WRONG_TRANSACTIONS_PERIOD) instead of answering
 * with what they have, so the read steps down until one is accepted. Intesa's extended
 * consent, for example, reaches past 90 days but not two years.
 */
export const BACKFILL_STEPS_DAYS = [730, 548, 395, 365, 270, 180, 120, SHARED_HISTORY_DAYS - 1] as const;
export const BACKFILL_DAYS = BACKFILL_STEPS_DAYS[0];
export const FALLBACK_BACKFILL_DAYS = BACKFILL_STEPS_DAYS.at(-1)!;
const MAX_PAGES_PER_ACCOUNT = 200;

export interface SyncOptions {
  /** scheduled: the Workflow's schedule, with no owner present. manual: Sync now on /setup. */
  trigger: SyncRun["trigger"];
  /**
   * Re-read every account from the backfill start, not just the last two weeks. For right
   * after a bank is connected or reconnected, when a fresh consent may share older history.
   * Accounts with no stored history yet are always read from the backfill start.
   */
  full: boolean;
  today: string;
}

/**
 * What one provider's sync found and did. It holds account names, so the Workflow passes it
 * between steps sealed (TransactionStore.sealFor).
 */
export interface ProviderSync {
  provider: string;
  /** False when the provider has no bank connected at all, not even one whose consent ended. */
  connected: boolean;
  /** False when its accounts could not be listed: its previously stored accounts are kept. */
  listed: boolean;
  entries: DirectoryEntry[];
  /** Undefined when they could not be read: the previous states are kept. */
  connections?: ConnectionStatus[];
  /** The IDs of those connections; undefined when unread or when the provider gives none. */
  connectionIds?: string[];
  accountsSynced: number;
  accountsFailed: number;
  /** Scheduled reads skipped to stay within the bank's daily allowance (see readsDue). */
  accountsDeferred: number;
  transactionsSaved: number;
  errorCodes: string[];
}

/** Scheduled runs land a few seconds apart from one day to the next; this absorbs it. */
const SPACING_SLACK_MS = 30 * 60_000;

// Timeouts and 5xx answers are often momentary; rate limits and refusals are not retried.
const TRANSIENT_CODES = new Set(["provider_timeout", "provider_error"]);
const RETRY_DELAY_MS = 300;

/** Retries a bank call once after a short pause when the failure looks momentary. */
export async function retryTransient<T>(load: () => Promise<T>): Promise<T> {
  try {
    return await load();
  } catch (error) {
    if (!(error instanceof PublicError) || !TRANSIENT_CODES.has(error.code)) throw error;
    await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS * (0.5 + Math.random())));
    return load();
  }
}

/** Every provider, then the merged account list. The Workflow runs the same calls as steps. */
export async function syncAll(
  providers: readonly BankProvider[],
  store: TransactionStore,
  options: SyncOptions,
  psu: PsuContext = {},
  now: () => number = Date.now,
): Promise<SyncRun> {
  const startedAt = now();
  const results = await Promise.all(providers.map((provider) => syncProvider(provider, psu, store, options, now)));
  return finishSync(store, results, { startedAt, trigger: options.trigger }, now);
}

/**
 * One provider: lists its accounts and their stable IDs, syncs each bank, then reads its
 * connection states. A bank failure is recorded and the sync goes on; a store failure is
 * thrown, so it is never mistaken for a bank one.
 */
export async function syncProvider(
  provider: BankProvider,
  psu: PsuContext,
  store: TransactionStore,
  options: SyncOptions,
  now: () => number = Date.now,
): Promise<ProviderSync> {
  const reader = provider.reader(psu);
  const result: ProviderSync = {
    provider: provider.name, connected: true, listed: true, entries: [],
    accountsSynced: 0, accountsFailed: 0, accountsDeferred: 0, transactionsSaved: 0, errorCodes: [],
  };
  const errorCodes = new Set<string>();

  try {
    const accounts: AccountSummary[] = await retryTransient(() => reader.listAccounts());
    // Without its stable ID an account's history would be filed under this consent's
    // account ID and lost at the next reconnect, so a provider that cannot say is skipped.
    const storageIds = await retryTransient(() => reader.storageIds?.() ?? Promise.resolve(new Map<string, string>()));
    result.entries = accounts.map((account) =>
      ({ provider: provider.name, storageId: storageIds.get(account.accountId) ?? account.accountId, account }));
  } catch (error) {
    // setup_required means no account is readable: either no bank is connected, or every
    // consent has ended. The connection states below tell the two apart.
    const { code } = publicErrorFields(error);
    if (code === "setup_required") result.connected = false;
    else {
      errorCodes.add(code);
      result.listed = false;
    }
  }

  const banks = [...groupBy(result.entries, ({ account }) => `${account.country}\u0000${account.institution}`).values()];
  for (const bank of await Promise.all(banks.map((entries) => syncBank(reader, store, entries, options, now)))) {
    result.accountsSynced += bank.accountsSynced;
    result.accountsFailed += bank.accountsFailed;
    result.accountsDeferred += bank.accountsDeferred;
    result.transactionsSaved += bank.transactionsSaved;
    for (const code of bank.errorCodes) errorCodes.add(code);
  }

  try {
    const statuses = await retryTransient(() => reader.connectionStatuses());
    // The IDs only decide which accounts stay; the saved states, which the tools show, leave them out.
    result.connections = statuses.map(({ connectionId: _id, ...status }) => ({ provider: provider.name, ...status }));
    const ids = statuses.flatMap(({ connectionId }) => connectionId === undefined ? [] : [connectionId]);
    if (ids.length === statuses.length) result.connectionIds = ids;
  } catch (error) {
    const { code } = publicErrorFields(error);
    if (code === "setup_required") {
      result.connections = [];
      result.connectionIds = [];
    }
    else errorCodes.add(code);
  }
  // A bank whose consent ended is still connected (and its history kept) until removed. If
  // the states could not be read, it is assumed to be, so nothing is deleted on a guess.
  if (!result.connected) result.connected = result.connections === undefined || result.connections.length > 0;
  result.errorCodes = [...errorCodes];
  return result;
}

/**
 * Whether a scheduled run should read an account now. Banks allow a few unattended reads a
 * day per account (PSD2: at most four, and each transactions or balances call counts); one
 * that refuses (ACCESS_EXCEEDED) teaches its allowance, and its reads are then spaced evenly
 * across the day instead of spending the allowance in the morning. Sync now, with the owner
 * present, is not counted by banks and is never held back.
 */
async function readsDue(
  store: TransactionStore,
  storageId: string,
  options: SyncOptions,
  now: number,
): Promise<boolean> {
  if (options.trigger !== "scheduled") return true;
  const runsPerDay = await store.runsPerDay(storageId, now);
  if (runsPerDay === undefined || runsPerDay >= DEFAULT_RUNS_PER_DAY) return true;
  const lastRead = (await store.coverage(storageId))?.syncedAt;
  return lastRead === undefined || now - lastRead >= 24 * 3_600_000 / runsPerDay - SPACING_SLACK_MS;
}

/**
 * One bank: each account's transactions in order, then their balances. After a rate limit
 * the rest of that bank's transactions wait for the next run, and an account the bank
 * refused is not asked for its balances either: they count against the same allowance.
 */
async function syncBank(
  reader: FinanceReader,
  store: TransactionStore,
  entries: readonly DirectoryEntry[],
  options: SyncOptions,
  now: () => number,
): Promise<Pick<ProviderSync, "accountsSynced" | "accountsFailed" | "accountsDeferred" | "transactionsSaved" | "errorCodes">> {
  let accountsSynced = 0;
  let accountsFailed = 0;
  let accountsDeferred = 0;
  let transactionsSaved = 0;
  const errorCodes = new Set<string>();
  const read: DirectoryEntry[] = [];
  for (const [index, entry] of entries.entries()) {
    if (!(await readsDue(store, entry.storageId, options, now()))) {
      accountsDeferred += 1;
      continue;
    }
    try {
      transactionsSaved += await syncAccount(reader, store, entry, options, now);
      accountsSynced += 1;
      read.push(entry);
    } catch (error) {
      if (isStoreUnavailable(error)) throw error;
      accountsFailed += 1;
      errorCodes.add(publicErrorFields(error).code);
      if (isBankRateLimit(error)) {
        if (options.trigger === "scheduled") await store.lowerRunsPerDay(entry.storageId, now());
        accountsFailed += entries.length - index - 1;
        break;
      }
      read.push(entry);
    }
  }

  // Balances of the accounts the bank let us read; one it refused would refuse these too.
  const balances: Array<{ storageId: string; balances: Balance[] }> = [];
  for (const { storageId, account } of read) {
    try {
      balances.push({ storageId, balances: (await retryTransient(() => reader.getBalances(account.accountId))).balances });
    } catch (error) {
      errorCodes.add(publicErrorFields(error).code);
      if (isBankRateLimit(error)) break;
    }
  }
  if (balances.length > 0) await store.saveBalances(options.today, balances, now());
  return { accountsSynced, accountsFailed, accountsDeferred, transactionsSaved, errorCodes: [...errorCodes] };
}

/** Saves the account and connection lists the tools show, and records the run. */
export async function finishSync(
  store: TransactionStore,
  results: readonly ProviderSync[],
  run: Pick<SyncRun, "startedAt" | "trigger">,
  now: () => number = Date.now,
): Promise<SyncRun> {
  const previous = await store.directory();
  const nothingConnected = results.every(({ connected }) => !connected);
  const errorCodes = new Set(results.flatMap(({ errorCodes: codes }) => codes));
  if (nothingConnected) errorCodes.add("setup_required");

  // A provider whose connections could not be read keeps its last known states.
  const connections = results.flatMap(({ provider, connections: listed }) =>
    listed ?? (previous?.connections ?? []).filter((connection) => connection.provider === provider));
  // An account the banks did not list this time stays while it is still the owner's: its
  // provider was not part of this sync (its secrets are missing or being fixed) or could
  // not be read, or its connection is still there (an expired consent's accounts are not
  // listed, but their history is still the owner's). Otherwise its bank was removed, so
  // the account leaves the list and its stored history is deleted. The connection is found
  // by its ID or by the bank's name: the ID catches a connection whose bank went unnamed at
  // connect, the name an account a renewed connection to the same bank no longer shares.
  const entries = results.flatMap(({ entries: listed }) => listed);
  const listedIds = new Set(entries.map(({ storageId }) => storageId));
  const synced = new Set(results.map(({ provider }) => provider));
  const unlisted = new Set(results.filter(({ listed }) => !listed).map(({ provider }) => provider));
  const connectionIds = new Map(results.flatMap(({ provider, connectionIds: ids }) => ids === undefined ? [] : [[provider, new Set(ids)] as const]));
  const stillConnected = ({ provider: owner, account }: DirectoryEntry) =>
    (account.connectionId !== undefined && connectionIds.get(owner)?.has(account.connectionId) === true) ||
    connections.some(({ provider, institution }) => provider === owner && institution === account.institution);
  const kept = (previous?.accounts ?? []).filter((entry) => !listedIds.has(entry.storageId) &&
    (!synced.has(entry.provider) || unlisted.has(entry.provider) || stillConnected(entry)));
  const accounts = [...entries, ...kept];
  await store.saveDirectory({ accounts, connections, savedAt: now() });
  const deleted = await store.deleteHistoryExcept(accounts.map(({ storageId }) => storageId));
  if (deleted > 0) console.log(JSON.stringify({ message: "Deleted the stored history of removed accounts", accounts: deleted }));

  const total = (field: "accountsSynced" | "accountsFailed" | "accountsDeferred" | "transactionsSaved") =>
    results.reduce((sum, result) => sum + result[field], 0);
  const finished: SyncRun = {
    ...run,
    finishedAt: now(),
    accountsSynced: total("accountsSynced"),
    accountsFailed: total("accountsFailed"),
    accountsDeferred: total("accountsDeferred"),
    transactionsSaved: total("transactionsSaved"),
    errorCodes: [...errorCodes].sort(),
  };
  await store.recordRun(finished);
  return finished;
}

/**
 * Reads one account from where its coverage ends to today. A first read (or a full one)
 * reaches as far back as the bank shares: in one read where the provider can find that day
 * itself, otherwise stepping down through set periods until the bank accepts one.
 */
export async function syncAccount(
  reader: Pick<FinanceReader, "listTransactions" | "listLongestTransactions">,
  store: TransactionStore,
  { storageId, account }: Pick<DirectoryEntry, "storageId" | "account">,
  { today, full }: Pick<SyncOptions, "today" | "full">,
  now: () => number = Date.now,
): Promise<number> {
  const coverage = await store.coverage(storageId);
  const backfill = coverage === undefined || full;
  // The days every bank shares: they always count as read, so an account opened recently is complete.
  const shared = addDays(today, -(SHARED_HISTORY_DAYS - 1));

  // A full read's coverage starts at the oldest transaction returned, never later than the
  // shared days: banks often accept a long window and quietly answer with ~90 days, and the
  // days before what they returned are unknown, not days without payments.
  const backfillFrom = (read: ScannedRead) => earlierDate(earliestDate(read.transactions) ?? today, shared);

  const save = (read: ScannedRead, covered: string) => {
    if (read.cutShort) {
      console.warn(JSON.stringify({ message: "A transaction read was cut short; it replaces nothing", institution: account.institution }));
    }
    // The answer replaces stored booked rows only over the shared days, so a bank that quietly
    // answers a long read with less never erases older history; corrections to booked
    // transactions happen within those days. Nor before the oldest booked transaction it
    // returned, so an answer that comes back empty or short replaces nothing it did not cover.
    // The first of those days is left out: a provider may pick its days in another time zone
    // than the dates it gives (see truelayer/client.ts).
    const oldestBooked = earliestDate(read.transactions.filter(({ status }) => status !== "pending"));
    const replaceBookedFrom = oldestBooked === undefined
      ? undefined
      : laterDate(addDays(laterDate(covered, shared), 1), oldestBooked);
    return store.save(storageId, { dateFrom: covered, dateTo: today }, read.transactions,
      { complete: !read.cutShort, now: now(), ...(replaceBookedFrom === undefined ? {} : { replaceBookedFrom }) });
  };

  const listLongest = reader.listLongestTransactions?.bind(reader);
  if (backfill && listLongest !== undefined) {
    const read = await scanAccount((continuationKey) => listLongest(account.accountId, continuationKey))
      .catch((error: unknown) => {
        // Only a bank refusing the period is worth the set periods; anything else would fail the same way.
        if (!isPeriodUnavailable(error)) throw error;
        console.warn(JSON.stringify({ message: "The bank refused the longest-history read; stepping down through set periods",
          institution: account.institution, code: publicErrorFields(error).code }));
        return undefined;
      });
    if (read !== undefined) return save(read, backfillFrom(read));
  }

  const attempts = backfill
    ? BACKFILL_STEPS_DAYS.map((days) => addDays(today, -days))
    // After missed runs, start where coverage ends so no gap opens.
    : [earlierDate(addDays(today, -SYNC_OVERLAP_DAYS), addDays(coverage.to, -1))];
  let lastError: unknown;
  for (const dateFrom of attempts) {
    let read: ScannedRead;
    try {
      read = await scanAccount((continuationKey) => reader.listTransactions(account.accountId,
        { dateFrom, dateTo: today, ...(continuationKey === undefined ? {} : { continuationKey }) }));
    } catch (error) {
      // Only "too far back" is worth a shorter read; anything else would fail the same way.
      if (!isPeriodUnavailable(error)) throw error;
      lastError = error;
      continue;
    }
    return save(read, backfill ? laterDate(dateFrom, backfillFrom(read)) : dateFrom);
  }
  throw lastError;
}

interface ScannedRead {
  transactions: Transaction[];
  /**
   * The page limit or a repeated cursor stopped the read, so it is not the whole window. A
   * bank that shares only part of the window (historyUnavailable) still answered in full for
   * what it shares.
   */
  cutShort: boolean;
}

function earliestDate(transactions: readonly Transaction[]): string | undefined {
  return transactions.flatMap(transactionDates).sort()[0];
}

function isPeriodUnavailable(error: unknown): boolean {
  return error instanceof PublicError && error.code === "provider_period_unavailable";
}

/** Pages through one account's transactions, each page read by `page` from its continuation key. */
async function scanAccount(page: (continuationKey: string | undefined) => Promise<TransactionPage>): Promise<ScannedRead> {
  const transactions: Transaction[] = [];
  const seen = new Set<string>();
  let continuationKey: string | undefined;
  for (let count = 0; count < MAX_PAGES_PER_ACCOUNT; count += 1) {
    const read = await retryTransient(() => page(continuationKey));
    transactions.push(...read.transactions);
    continuationKey = read.continuationKey;
    if (continuationKey === undefined) return { transactions, cutShort: false };
    if (seen.has(continuationKey)) break;
    seen.add(continuationKey);
  }
  return { transactions, cutShort: true };
}
