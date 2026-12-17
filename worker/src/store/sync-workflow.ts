// The sync as a Cloudflare Workflow: started by its own cron schedule (four times a day, no
// owner present) and by Sync now on /setup. Each provider is its own step, so a provider
// that fails or a Worker that restarts costs only that step, and a Sync now keeps running
// after the page is closed.
//
// Workflows persist every step's return value with the instance (EU jurisdiction, see
// cloudflare.config.ts). Steps therefore return only counts, public error codes and sealed
// values: each provider's result and the owner's PSU context are sealed with the store key,
// for this instance only.
import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep, type WorkflowStepConfig } from "cloudflare:workers";
import { NonRetryableError } from "cloudflare:workflows";
import { categoriesAlert, connectionsAlert, sendAlert, staleAccounts, staleAlert, syncFailedAlert, type AlertEnv } from "../alerts";
import { todayIsoDate } from "../lib/dates";
import { escapeHtml } from "../lib/web";
import type { PsuContext } from "../lib/psu";
import { configuredProviders, type ProviderEnv } from "../providers/registry";
import type { BankProvider } from "../providers/types";
import { openTransactionStore } from "./binding";
import { categorisePayees, decisionModel, type CategoriseResult, type DecisionModel } from "./categorise";
import { describeError, isMomentaryFailure, isStoreUnavailable } from "./errors";
import { finishSync, syncProvider, type ProviderSync } from "./sync";
import type { SyncRun, TransactionStore } from "./transaction-store";

export interface SyncParams {
  /** Re-read every account from the backfill start (right after connecting a bank). */
  full?: boolean;
  /** The owner's PSU context, sealed for this instance (TransactionStore.sealFor). */
  psu?: string;
  /** When Sync now was pressed (epoch milliseconds). */
  requestedAt?: number;
}

export type SyncOutcome = SyncRun | { skipped: "another_sync_running" };

/** Longer than the banks' steps take, and renewed by each categorising round after them; a run that dies frees the slot when it expires. */
const LOCK_TTL_MS = 2 * 60 * 60_000;
// D1 hiccups are retried. A provider step is retried once at most: a retry reads the banks
// again, and unattended reads are limited to four a day. Bank errors are not thrown at
// all (they are recorded in the run), so only store failures reach these retries.
const STEP: WorkflowStepConfig = { retries: { limit: 3, delay: "10 seconds", backoff: "exponential" }, timeout: "2 minutes" };
// A two-year backfill can take a while; a timed-out step would read the banks again.
const PROVIDER_STEP: WorkflowStepConfig = { retries: { limit: 1, delay: "1 minute", backoff: "constant" }, timeout: "30 minutes" };
// Reads only the store and Workers AI, so a retry costs nothing at the banks.
const CATEGORY_STEP: WorkflowStepConfig = { retries: { limit: 1, delay: "1 minute", backoff: "constant" }, timeout: "10 minutes" };
/**
 * Categorising rounds one sync may run. A round stops at the call cap (MAX_CALLS_PER_RUN), which
 * keeps it under the gateway's calls a minute; after a minute's cool-down the next one goes on, so
 * a bank added with a long history is categorised in this sync, not over the next scheduled ones.
 * Rounds read only the store and Workers AI, never the banks.
 */
export const MAX_CATEGORY_ROUNDS = 5;
const CATEGORY_COOL_DOWN = "1 minute";

/** What a sync needs from the Worker: its store, its banks and its alert settings. */
export interface SyncDeps {
  openStore(): Promise<TransactionStore>;
  providers(): readonly BankProvider[];
  alerts: AlertEnv;
  /** Workers AI, for payee categories; without it the sync skips them. */
  ai?: DecisionModel;
  /** One categorising round; categorisePayees unless a test says otherwise. */
  categorise?: (store: TransactionStore, ai: DecisionModel) => Promise<CategoriseResult>;
}

export class FinanceSync extends WorkflowEntrypoint<Env, SyncParams> {
  override run(event: Readonly<WorkflowEvent<SyncParams>>, step: WorkflowStep): Promise<SyncOutcome> {
    const env = this.env as unknown as ProviderEnv & AlertEnv;
    const ai = decisionModel(this.env.AI, this.env.AI_GATEWAY_ID);
    return runSyncWorkflow({
      openStore: () => openTransactionStore(env as never),
      providers: () => configuredProviders(env),
      alerts: env,
      ...(ai === undefined ? {} : { ai }),
    }, event, step);
  }
}

type Steps = Pick<WorkflowStep, "do" | "sleep">;

export async function runSyncWorkflow(
  deps: SyncDeps,
  event: Readonly<WorkflowEvent<SyncParams>>,
  step: Steps,
): Promise<SyncOutcome> {
  const id = event.instanceId;
  const scheduled = event.schedule !== undefined;
  const store = async (): Promise<TransactionStore> => {
    try {
      return await deps.openStore();
    } catch (error) {
      // A broken store needs the owner, not a retry. A D1 hiccup (database_error) is retried.
      if (isStoreUnavailable(error) && !isMomentaryFailure(error.failure)) {
        throw new NonRetryableError(error.message, `store_unavailable:${error.failure}`);
      }
      throw error;
    }
  };

  try {
    const taken = await step.do("take the sync slot", STEP, async () =>
      (await store()).acquireSyncLock(id, Date.now(), LOCK_TTL_MS));
    // The other sync reads the same banks right now; this one would only spend their limits.
    if (!taken) return { skipped: "another_sync_running" };
    try {
      return await sync(deps, event, step, store);
    } finally {
      await step.do("free the sync slot", STEP, async () => (await store()).releaseSyncLock(id));
    }
  } catch (error) {
    const described = describeError(error);
    console.error(JSON.stringify({ message: "Sync failed", scheduled, ...described }));
    if (scheduled) await step.do("alert: sync failed", STEP, () => sendAlert(deps.alerts, syncFailedAlert(described.errorType)));
    throw error;
  }
}

async function sync(
  deps: SyncDeps,
  event: Readonly<WorkflowEvent<SyncParams>>,
  step: Steps,
  store: () => Promise<TransactionStore>,
): Promise<SyncRun> {
  const id = event.instanceId;
  const scheduled = event.schedule !== undefined;
  // When the run was due, not the clock: a step replayed later still syncs the same day.
  // (event.timestamp is not the run time for a scheduled instance.)
  const startedAt = event.schedule?.scheduledTime ?? event.payload?.requestedAt ?? event.timestamp.getTime();
  const options = { trigger: scheduled ? "scheduled" as const : "manual" as const,
    full: !scheduled && event.payload?.full === true, today: todayIsoDate(startedAt) };

  // One step per provider: it lists its accounts once and syncs its banks. Its result holds
  // account names, so it is returned sealed and the instance keeps only ciphertext.
  const sealed = await Promise.all(deps.providers().map((provider) =>
    step.do(`sync ${provider.name}`, PROVIDER_STEP, async () => {
      const opened = await store();
      const psu = event.payload?.psu === undefined ? {} : await opened.openFor<PsuContext>(id, "psu", event.payload.psu);
      return opened.sealFor(id, `provider:${provider.name}`, await syncProvider(provider, psu, opened, options));
    })));

  const run = await step.do("save the account list", STEP, async () => {
    const opened = await store();
    const results = await Promise.all(deps.providers().map((provider, index) =>
      opened.openFor<ProviderSync>(id, `provider:${provider.name}`, sealed[index]!)));
    const finished = await finishSync(opened, results, { startedAt, trigger: options.trigger });
    // Logged in the step: code outside steps runs again each time the instance wakes from a sleep.
    // Counts and public codes only: never amounts, payees or account details.
    console.log(JSON.stringify({ message: "Sync finished", trigger: finished.trigger, full: options.full,
      accountsSynced: finished.accountsSynced, accountsFailed: finished.accountsFailed, accountsDeferred: finished.accountsDeferred,
      transactionsSaved: finished.transactionsSaved,
      errorCodes: finished.errorCodes }));
    return finished;
  });

  // Categories come from the stored copy, after it is up to date. They are a convenience:
  // a failure is logged and retried next run, never a failed sync.
  const ai = deps.ai;
  if (ai !== undefined) {
    const categorise = deps.categorise ?? categorisePayees;
    let result: CategoriseResult | undefined;
    let failure: string | undefined;
    let round = 1;
    try {
      for (; round <= MAX_CATEGORY_ROUNDS; round += 1) {
        if (round > 1) await step.sleep(`cool down before categorising again (round ${round})`, CATEGORY_COOL_DOWN);
        const name = round === 1 ? "categorise payees" : `categorise payees (round ${round})`;
        const answer = await step.do(name, CATEGORY_STEP, async () => {
          const opened = await store();
          // Rounds can outlast the slot taken at the start: each renews it, and none runs once
          // another sync has it, as that one reads the banks now.
          if (!(await opened.acquireSyncLock(id, Date.now(), LOCK_TTL_MS))) return { slotLost: true as const };
          return { result: await categorise(opened, ai) };
        });
        if ("slotLost" in answer) {
          console.warn(JSON.stringify({ message: "Categorising stopped: another sync has the slot", round }));
          break;
        }
        result = answer.result;
        if (!moreToCategorise(result)) break;
      }
      if (round > MAX_CATEGORY_ROUNDS && result !== undefined && moreToCategorise(result)) {
        // Counts only. What is left is asked next sync; a rate limit that never clears shows here.
        console.warn(JSON.stringify({ message: "Categorising rounds ran out", rounds: MAX_CATEGORY_ROUNDS, stoppedBy: result.stoppedBy ?? null, left: leftToCategorise(result) }));
      }
    } catch (error) {
      const described = describeError(error);
      failure = described.errorType;
      console.error(JSON.stringify({ message: "Categorising payees failed", round, ...described }));
    }
    const alert = scheduled ? categoriesAlert(result, failure) : undefined;
    if (alert !== undefined) await step.do("alert: payee categories", STEP, () => sendAlert(deps.alerts, alert));
  }

  if (scheduled) {
    await step.do("alert: stale accounts and connections", STEP, async () => {
      const view = await (await store()).view();
      const { directory } = view;
      const problems = staleAlert(staleAccounts(view, run.finishedAt), run);
      if (problems !== undefined) await sendAlert(deps.alerts, problems);
      // Consents run out every few months; say so before data stops, not after.
      const attention = connectionsAlert(directory?.connections ?? []);
      if (attention !== undefined) await sendAlert(deps.alerts, attention);
    });
  }
  return run;
}

/** Stops that another round, after the cool-down, can get past: a rate limit, or a database hiccup. */
const PASSING_STOPS: ReadonlySet<CategoriseResult["stoppedBy"]> = new Set(["gateway_refused:429", "store_unavailable:database_error"]);

/**
 * True when a round left questions unasked that another round can ask: it reached the call cap,
 * or stopped for something that passes (PASSING_STOPS). Out of credit or a broken store would
 * refuse the next round too. Failed answers alone start no round: they stay due, so a round
 * that runs anyway asks them again, else the next sync does.
 */
function moreToCategorise(result: CategoriseResult): boolean {
  if (result.stoppedBy !== undefined && !PASSING_STOPS.has(result.stoppedBy)) return false;
  return leftToCategorise(result) > 0;
}

function leftToCategorise(result: CategoriseResult): number {
  return result.merchantNames.skipped + result.samePayees.skipped + result.skipped + result.income.skipped;
}

const MANUAL_ID = /^manual-[0-9]{13}-[0-9a-f]{8}$/;

/** A new Sync now instance ID. */
export function manualSyncId(): string {
  return `manual-${Date.now()}-${crypto.randomUUID().slice(0, 8)}`;
}

/**
 * Sync now: starts a run with the owner's PSU context and returns its instance ID: id when
 * given (a sync task chose it when it was created), a new one otherwise.
 */
export async function startManualSync(
  workflow: Workflow<SyncParams>,
  store: TransactionStore,
  psu: PsuContext,
  full: boolean,
  id = manualSyncId(),
): Promise<string> {
  if (!MANUAL_ID.test(id)) throw new Error("Not a Sync now instance ID");
  await workflow.create({ id, params: { full, psu: await store.sealFor(id, "psu", psu), requestedAt: Date.now() } });
  return id;
}

/**
 * Where a Sync now run is. running: queued or under way; skipped: another sync held the slot,
 * so this one did nothing; failed: the run errored or was stopped (error names why).
 * not_found for an ID that is not a Sync now instance or that the Workflow no longer keeps.
 * other: a Workflow status this code does not know yet, passed on as it is.
 */
export type SyncState =
  | { state: "running" | "complete" | "skipped" | "not_found" }
  | { state: "failed"; error: string }
  | { state: "other"; status: string };

export async function syncStatus(workflow: Workflow<SyncParams>, id: string): Promise<SyncState> {
  const sync = await findSync(workflow, id);
  // The API and the pages have no "lookup failed": they read it as not found, as before.
  return sync.state === "unavailable" ? { state: "not_found" } : sync;
}

/**
 * Where a Sync now run is, as syncStatus, but telling a lookup that failed (unavailable,
 * logged) from an instance that does not exist (not_found): a sync task decides by it whether
 * its link started the sync.
 */
export async function findSync(workflow: Workflow<SyncParams>, id: string): Promise<SyncState | { state: "unavailable" }> {
  if (!MANUAL_ID.test(id)) return { state: "not_found" };
  let status: InstanceStatus;
  try {
    status = await (await workflow.get(id)).status();
  } catch (error) {
    // Workflows names a missing instance in the message: instance.not_found.
    if (error instanceof Error && error.message.includes("instance.not_found")) return { state: "not_found" };
    console.error(JSON.stringify({ message: "Sync lookup failed", errorType: error instanceof Error ? error.name : "UnknownError" }));
    return { state: "unavailable" };
  }
  switch (status.status) {
    case "queued":
    case "running":
    case "waiting":
      return { state: "running" };
    case "complete": {
      const output = status.output as SyncOutcome | undefined;
      return { state: output !== undefined && "skipped" in output ? "skipped" : "complete" };
    }
    case "errored":
    case "terminated":
      // Cut to what a sync task stores.
      return { state: "failed", error: (status.error?.name ?? status.status).slice(0, 100) };
    default:
      console.warn(JSON.stringify({ message: "Sync status unknown", status: status.status }));
      return { state: "other", status: status.status };
  }
}

/**
 * Shown on /setup and /done while a Sync now runs: the page reloads itself until the run ends.
 * Empty for an ID that is not a Sync now instance.
 */
export async function syncProgress(workflow: Workflow<SyncParams>, id: string): Promise<{ running: boolean; html: string }> {
  const done = (html: string) => ({ running: false, html });
  if (!MANUAL_ID.test(id)) return done("");
  const sync = await syncStatus(workflow, id);
  switch (sync.state) {
    case "not_found":
      return done(`<p><strong>That sync could not be found.</strong></p>`);
    case "running":
      return { running: true, html: `<p><strong>Syncing…</strong> This page reloads until the sync is done. You can close it: the sync keeps running.</p>` };
    case "skipped":
      return done(`<p><strong>Another sync was already running</strong>, so this one did nothing. Its result shows below when it ends.</p>`);
    case "complete":
      return done(`<p><strong>Sync done.</strong></p>`);
    case "failed":
      return done(`<p><strong>The sync failed</strong> (<code>${escapeHtml(sync.error)}</code>). The Worker logs say why.</p>`);
    default:
      return done(`<p><strong>Sync ${escapeHtml(sync.status)}.</strong></p>`);
  }
}

/** While a sync runs, /setup is just this: it reloads every few seconds without reading the banks. */
export function syncingPage(progress: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="refresh" content="3"><title>Syncing</title></head><body><main><h1>Personal Finance MCP</h1>${progress}</main></body></html>`;
}
