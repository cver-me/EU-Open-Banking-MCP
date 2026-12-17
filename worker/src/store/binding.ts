// Opens the TransactionStore from the Worker's bindings: the D1 database and the
// encryption key. The key is a Secrets Store secret in production and a plain secret in
// development and tests. The store is required: anything missing, a key that cannot be
// read or a key that does not match the stored rows is a StoreUnavailableError.
import { staleAccounts, type StaleAccount } from "../alerts";
import { escapeHtml } from "../lib/web";
import { asStoreFailure, describeError, isRetryable, StoreUnavailableError, type StoreFailure } from "./errors";
import { TransactionStore, type SyncRun } from "./transaction-store";

export interface StoreEnv {
  FINANCE_DB?: unknown;
  STORE_ENCRYPTION_KEY?: unknown;
}

// One verified store per database and key binding, for the life of the isolate.
const opened = new WeakMap<object, { keyBinding: unknown; store: Promise<TransactionStore> }>();

/**
 * The verified store. Never a half-working store. Requests that arrive together share one
 * opening. When it fails on the database, or with an error that is not the store's own, each
 * waiting request opens the store once more for itself: the failure may belong to the request
 * that started the opening (its I/O is cut when it is cancelled), or be a momentary D1 one.
 */
export async function openTransactionStore(env: StoreEnv): Promise<TransactionStore> {
  try {
    return await sharedOpening(env);
  } catch (error) {
    if (!isRetryable(error)) throw error;
    console.warn(JSON.stringify({ message: "Opening the store failed, retrying", ...describeError(error) }));
    // The failed opening is already forgotten (sharedOpening), so this starts a new one.
    return await asStoreFailure("database_error", () => sharedOpening(env));
  }
}

function sharedOpening(env: StoreEnv): Promise<TransactionStore> {
  const db = env.FINANCE_DB as D1Database | undefined;
  const keyBinding = env.STORE_ENCRYPTION_KEY;
  if (db === undefined) return Promise.reject(new StoreUnavailableError("database_missing"));
  if (keyBinding === undefined) return Promise.reject(new StoreUnavailableError("key_missing"));
  let store = opened.get(db)?.keyBinding === keyBinding ? opened.get(db)?.store : undefined;
  if (store === undefined) {
    store = (async () => {
      const verified = new TransactionStore(db, await readKey(keyBinding));
      // Checks the schema and that this key opens what is already stored, before any use.
      await verified.ready();
      return verified;
    })();
    // A failure is retried on the next request instead of being remembered.
    const attempt = store;
    attempt.catch(() => {
      if (opened.get(db)?.store === attempt) opened.delete(db);
    });
    opened.set(db, { keyBinding, store: attempt });
  }
  return store;
}

async function readKey(binding: unknown): Promise<string> {
  let value: unknown = binding;
  if (typeof binding === "object" && binding !== null && "get" in binding && typeof binding.get === "function") {
    try {
      value = await (binding as SecretsStoreSecret).get();
    } catch {
      throw new StoreUnavailableError("key_missing");
    }
  }
  if (typeof value !== "string" || value.trim() === "") throw new StoreUnavailableError("key_missing");
  return value;
}

/** Shown on /setup in place of the stored history when it cannot be used. */
export function storeFailureSection(failure: StoreFailure): string {
  return `<h2>Stored history</h2>
<p><strong>Stored history is unavailable (<code>${escapeHtml(failure)}</code>).</strong> The MCP tools and syncing are switched off until it is fixed, so nothing is served from the banks without it.</p>
<p>${escapeHtml(FAILURE_HELP[failure])}</p>`;
}

const FAILURE_HELP: Record<StoreFailure, string> = {
  key_missing: "The encryption key could not be read. Check that the Secrets Store secret bound as STORE_ENCRYPTION_KEY exists and is bound to this Worker.",
  key_invalid: "The encryption key is not 32 bytes of base64.",
  key_mismatch: "The encryption key is not the one the stored history was sealed with. Restore the original key; a new key cannot open the existing rows.",
  database_missing: "The FINANCE_DB database binding is missing.",
  database_error: "The database could not be queried. This may be momentary; reload in a minute.",
  row_unreadable: "A stored row could not be opened with the key: the data is damaged or was moved.",
};

/** What is stored and how the last sync went, as data: the /setup section and finance_get_status (MCP and API) read this. */
export async function storeStatus(store: TransactionStore, now = Date.now()): Promise<{
  accountsStored: number;
  coveredFrom?: string;
  lastSync?: SyncRun;
  /** The accounts behind, by the alert email's rule. */
  staleAccounts: StaleAccount[];
}> {
  const [view, lastRun] = await Promise.all([store.view(), store.lastRun()]);
  const earliest = [...view.coverage.values()].map(({ from }) => from).sort()[0];
  return {
    accountsStored: view.coverage.size,
    ...(earliest === undefined ? {} : { coveredFrom: earliest }),
    ...(lastRun === undefined ? {} : { lastSync: lastRun }),
    staleAccounts: staleAccounts(view, now),
  };
}

/** The stored history when it works, or why it cannot be used. */
export type OpenedStore = { store: TransactionStore } | { failure: StoreFailure };

/** Why the store cannot be used, in words, for a failure code. */
export function storeFailureHelp(failure: StoreFailure): string {
  return FAILURE_HELP[failure];
}

/**
 * The "Stored history" part of /setup: what is stored and when it last synced. No bank
 * call. Right after a bank is connected, it asks for a sync while the new consent is fresh.
 */
export async function storeSection(store: TransactionStore, justConnected = false): Promise<string> {
  const { accountsStored, coveredFrom: earliest, lastSync: lastRun } = await storeStatus(store);
  const lastRunText = lastRun === undefined
    ? "No sync has run yet."
    : `Last sync ${escapeHtml(new Date(lastRun.finishedAt).toISOString().replace("T", " ").slice(0, 16))} UTC (${escapeHtml(lastRun.trigger)}): ` +
      `${Number(lastRun.accountsSynced)} account(s) synced, ${Number(lastRun.accountsFailed)} failed, ` +
      (lastRun.accountsDeferred > 0 ? `${Number(lastRun.accountsDeferred)} left for a later sync (the bank's daily limit), ` : "") +
      `${Number(lastRun.transactionsSaved)} transaction(s) saved` +
      (lastRun.errorCodes.length === 0 ? "." : `; errors: ${lastRun.errorCodes.map((code) => `<code>${escapeHtml(code)}</code>`).join(", ")}.`);
  const prompt = justConnected
    ? `<p><strong>Press Sync now to save this bank's full history.</strong> Some banks share transactions older than 90 days only shortly after you log in. Until then the tools do not show this bank.</p>\n`
    : "";
  return `<h2>Stored history</h2>
${prompt}<p>${accountsStored} account(s) stored${earliest === undefined ? "" : `, covering from ${escapeHtml(earliest)}`}. The MCP tools answer from this copy only; it syncs automatically every six hours, encrypted in the Worker's EU database.</p>
<p>${lastRunText}</p>
<form method="post" action="/sync">${justConnected ? `<input type="hidden" name="full" value="1">` : ""}<button type="submit">Sync now</button></form>
<p>${justConnected
    ? "This sync reads again all the history each bank shares and can take a minute."
    : "Sync now reads the last two weeks from every bank (and the full history of any account not stored yet), so the tools show the latest payments."}</p>`;
}
