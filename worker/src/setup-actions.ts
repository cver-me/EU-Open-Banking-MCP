// The setup operations' work (src/operations/setup.ts), over the Worker's providers, store,
// sync Workflow and one-time links. Provider differences stay behind ProviderSetup. Built per request by src/index.ts for the MCP server and the API.
import { alertsConfigured, type AlertEnv } from "./alerts";
import { PublicError } from "./errors";
import type { PsuContext } from "./lib/psu";
import type { ConnectRequest, ConnectResult, SetupActions, SetupLink, SetupStatus, SyncTask, SyncTaskEnd, SyncTaskState } from "./operations/operation";
import { problemsOf } from "./operations/setup";
import { PROVIDER_MODULES } from "./providers/registry";
import { publicErrorFields } from "./providers/shared";
import type { BankProvider, SetupConnection } from "./providers/types";
import { landing, LINK_PATH, syncTaskLinkToken, type LinkAction, type LinkUse, type SetupFlows, type SyncTaskRecord } from "./setup-flows";
import { storeFailureHelp, storeStatus, type OpenedStore } from "./store/binding";
import { isStoreUnavailable, StoreUnavailableError, type StoreFailure } from "./store/errors";
import { findSync, manualSyncId, startManualSync, syncStatus, type SyncParams, type SyncState } from "./store/sync-workflow";

export interface SetupDeps {
  /** The Worker's origin, for the links it hands out. */
  origin: string;
  /** The configured providers; throws when their configuration is invalid. */
  providers(): BankProvider[];
  flows: SetupFlows;
  opened: OpenedStore;
  alerts: AlertEnv;
  /** The sync Workflow, which Sync now starts an instance of. */
  workflow: Workflow<SyncParams>;
}

/** How long after its link expires a task still waits for a sync that link may be starting. */
const START_GRACE_MS = 60_000;

export function setupActions(deps: SetupDeps): SetupActions {
  const link = async (action: LinkAction): Promise<SetupLink> => {
    const { token, expiresAt } = await deps.flows.createLink(action);
    return { link: `${deps.origin}${LINK_PATH}${token}`, expiresAt };
  };

  const startSync = async (psu: PsuContext, full: boolean, runId?: string) => {
    if ("failure" in deps.opened) throw new StoreUnavailableError(deps.opened.failure);
    return startManualSync(deps.workflow, deps.opened.store, psu, full, runId);
  };

  /**
   * Where a sync task is now. Once its link is used, what used it decides: the sync it started
   * (then the sync does), the error that stopped the sync starting, or a cancel or decline.
   * Before that, the task's own record does. The Workflow is asked before the task ends as
   * "not opened in time": the link may have started the sync without that being recorded.
   * A Workflow lookup that fails never ends the task: it reads as still waiting.
   */
  const currentState = async (taskId: string, task: SyncTaskRecord): Promise<SyncTaskState> => {
    const use = await deps.flows.linkUse(task.runId);
    if (use !== undefined) {
      if ("stopped" in use) return use.stopped === "cancelled" ? { status: "cancelled" } : { status: "completed", problem: "declined" };
      if ("error" in use) return { status: "completed", problem: "failed", error: use.error };
      return fromSync(await findSync(deps.workflow, task.runId)) ?? { status: "working", waitingFor: "sync" };
    }
    const now = Date.now();
    if (now < task.linkExpiresAt) {
      return task.accepted === true
        ? { status: "working", waitingFor: "link" }
        : { status: "input_required", link: `${deps.origin}${LINK_PATH}${await syncTaskLinkToken(taskId)}` };
    }
    // A link opened just before it expired may still be starting the sync.
    if (now < task.linkExpiresAt + START_GRACE_MS) return { status: "working", waitingFor: "link" };
    const sync = await findSync(deps.workflow, task.runId);
    if (sync.state === "not_found") return { status: "completed", problem: "link_expired" };
    return fromSync(sync) ?? { status: "working", waitingFor: sync.state === "unavailable" ? "link" : "sync" };
  };

  /** A sync task as its client sees it. Its time moves when its status changes; an end state is kept as it is. */
  const syncTask = async (taskId: string, task: SyncTaskRecord): Promise<SyncTask> => {
    const times = { createdAt: task.createdAt, updatedAt: task.updatedAt, expiresAt: task.expiresAt };
    if (task.final !== undefined) return { ...times, state: task.final };
    const state = await currentState(taskId, task);
    const seen = "waitingFor" in state ? `${state.status}:${state.waitingFor}` as const : state.status;
    if (seen === task.seen) return { ...times, state };
    const final = state.status === "completed" || state.status === "cancelled" ? state : undefined;
    const updated = await deps.flows.updateSyncTask(taskId, { seen, ...(final === undefined ? {} : { final }) });
    // Another poll may have ended it first: the stored end is the one every poll reports.
    if (updated?.final !== undefined) return { ...times, updatedAt: updated.updatedAt, state: updated.final };
    return { ...times, updatedAt: updated?.updatedAt ?? times.updatedAt, state };
  };

  return {
    async status(): Promise<SetupStatus> {
      let configured: Set<string> = new Set();
      let providerConfiguration: SetupStatus["providerConfiguration"] = "valid";
      try {
        configured = new Set(deps.providers().map(({ name }) => name));
      } catch (error) {
        // Invalid secrets are not the same as none: say so, so the owner fixes them.
        providerConfiguration = "invalid";
        console.error(JSON.stringify({ message: "Invalid Worker configuration", errorType: error instanceof Error ? error.name : "UnknownError" }));
      }
      return {
        store: await storeState(deps.opened),
        providers: PROVIDER_MODULES.map(({ key, label }) => ({ label, configured: configured.has(key) })),
        providerConfiguration,
        alerts: { configured: alertsConfigured(deps.alerts) },
        setupPage: `${deps.origin}/setup`,
      };
    },

    async connections() {
      const [results, listed] = await Promise.all([Promise.all(providers(deps).map(async (provider) => {
        try {
          return { connections: await provider.setup.connections() };
        } catch (error) {
          // One provider failing must not hide the others' connections.
          const { code } = publicErrorFields(error);
          console.error(JSON.stringify({ message: "Connections could not be read", provider: provider.name, code, errorType: error instanceof Error ? error.name : "UnknownError" }));
          return { error: { banks: provider.label, code } };
        }
      })), accountsByConnection(deps.opened)]);
      return {
        connections: results.flatMap((result) => result.connections ?? [])
          .map((connection) => listed === undefined ? connection : { ...connection, accounts: listed.get(`${connection.provider}\u0000${connection.connectionId}`) ?? [] }),
        errors: results.flatMap((result) => result.error ?? []),
      };
    },

    async banks({ query, ...filter }) {
      const { setup } = providerFor(deps, filter.country);
      if (setup.institutions === undefined) {
        throw new PublicError(`Banks in ${filter.country} are picked on the page the connect link opens.`, "not_supported");
      }
      return matchingBanks(await setup.institutions(filter), query);
    },

    async connect({ country, bank, psuType = "personal" }: ConnectRequest): Promise<ConnectResult> {
      const provider = providerFor(deps, country);
      // Where the provider lists its banks, the name picks one; elsewhere the owner picks on its page.
      if (provider.setup.institutions !== undefined) {
        if (bank === undefined) throw new PublicError(`Give the bank's name to connect a bank in ${country}.`, "invalid_request");
        const matching = matchingBanks(await provider.setup.institutions({ country, psuType }), bank);
        const institution = matching.find((name) => name.toLocaleLowerCase() === bank.toLocaleLowerCase()) ??
          (matching.length === 1 ? matching[0] : undefined);
        if (institution === undefined) return { result: "choose_bank", banks: matching.slice(0, BANK_CHOICES), total: matching.length };
        return { result: "link", ...await link({ action: "connect", provider: provider.name, institution, country, psuType }) };
      }
      return { result: "link", ...await link({ action: "connect", provider: provider.name }) };
    },

    async renewLink(connectionId: string) {
      // Renewing asks the same bank again: where the provider lists banks, its details come
      // from the connection; elsewhere the owner picks it again on the provider's page.
      const { provider, connection } = await providerHolding(deps, connectionId);
      if (provider.setup.institutions === undefined) return link({ action: "connect", provider: provider.name, replaces: connectionId });
      const { institution, country, psuType } = connection;
      if (institution === undefined || country === undefined || psuType === undefined) {
        throw new PublicError("This connection does not say which bank it is with; connect the bank again instead.", "connection_incomplete");
      }
      return link({ action: "connect", provider: provider.name, institution, country, psuType, replaces: connectionId });
    },

    async removeConnection(connectionId: string) {
      await (await providerHolding(deps, connectionId)).provider.setup.remove(connectionId);
    },

    async syncLink(full: boolean) {
      if ("failure" in deps.opened) throw new StoreUnavailableError(deps.opened.failure);
      return link({ action: "sync", full });
    },

    startSync,

    syncState: (id: string) => syncStatus(deps.workflow, id),

    async followLink(token: string, psu: PsuContext) {
      const action = await deps.flows.useLink(token);
      if (action === undefined) return undefined;
      if (action.action === "sync") {
        if (action.runId === undefined) return { redirect: landing("link", `sync=${encodeURIComponent(await startSync(psu, action.full))}`) };
        // A sync task's link: record whether the sync started, for the task to report. A
        // record that fails to write is logged; the task then asks the Workflow instead.
        const runId = action.runId;
        const record = async (use: LinkUse) => {
          try {
            await deps.flows.recordLinkUse(runId, use);
          } catch (error) {
            console.error(JSON.stringify({ message: "Sync task link use not recorded", use: Object.keys(use)[0], errorType: error instanceof Error ? error.name : "UnknownError" }));
          }
        };
        try {
          await startSync(psu, action.full, runId);
        } catch (error) {
          await record({ error: error instanceof PublicError ? error.code : "start_failed" });
          throw error;
        }
        await record({ startedAt: Date.now() });
        return { redirect: landing("link", `sync=${encodeURIComponent(action.runId)}`) };
      }
      const { action: _, provider: name, ...request } = action;
      const provider = providers(deps).find((candidate) => candidate.name === name);
      if (provider === undefined) throw new PublicError("This bank's provider is no longer configured. Ask for a new link.", "not_configured");
      return { redirect: await provider.setup.startConnect(request, deps.origin, "link") };
    },

    async syncTask(full: boolean) {
      if ("failure" in deps.opened) throw new StoreUnavailableError(deps.opened.failure);
      const { taskId, task } = await deps.flows.createSyncTask(full, manualSyncId());
      return { taskId, ...await syncTask(taskId, task) };
    },

    async syncTaskState(taskId: string) {
      const task = await deps.flows.syncTask(taskId);
      return task === undefined ? undefined : syncTask(taskId, task);
    },

    async answerSyncTask(taskId: string, answer: "accept" | "decline" | "cancel") {
      const task = await deps.flows.syncTask(taskId);
      if (task === undefined) return false;
      // The request is answered once: an answer after an accept is ignored, as the spec asks.
      if (task.accepted === true) return true;
      if (answer === "accept") return deps.flows.acceptSyncTask(taskId);
      // A decline stops the link, unless the owner opened it first: then the sync decides.
      await deps.flows.stopSyncTask(taskId, "declined");
      return true;
    },

    async cancelSyncTask(taskId: string) {
      // Only a link still unused stops; a sync the link started runs on, as stopping it
      // halfway would gain nothing, and an ended task stays as it ended.
      if (await deps.flows.stopSyncTask(taskId, "cancelled")) return true;
      return await deps.flows.syncTask(taskId) !== undefined;
    },
  };
}

/**
 * The accounts the last sync listed, by provider and connection. Undefined when the stored
 * history cannot be read: the connections still list, without their accounts.
 */
async function accountsByConnection(opened: OpenedStore): Promise<Map<string, SetupConnection["accounts"]> | undefined> {
  if ("failure" in opened) return undefined;
  try {
    const byConnection = new Map<string, NonNullable<SetupConnection["accounts"]>>();
    // A view, not the bare directory: it carries the owner's account names.
    for (const { provider, account } of (await opened.store.view()).directory?.accounts ?? []) {
      if (account.connectionId === undefined) continue;
      const { accountId, currency, cashAccountType, product, description, nickname } = account;
      const key = `${provider}\u0000${account.connectionId}`;
      byConnection.set(key, [...byConnection.get(key) ?? [], {
        accountId, currency, cashAccountType,
        ...(product === undefined ? {} : { product }),
        ...(description === undefined ? {} : { description }),
        ...(nickname === undefined ? {} : { nickname }),
      }]);
    }
    return byConnection;
  } catch (error) {
    if (!isStoreUnavailable(error)) throw error;
    console.error(JSON.stringify({ message: "Connection accounts could not be read", failure: error.failure }));
    return undefined;
  }
}

/** The stored history's state; a store that opened but fails to read is reported, not thrown. */
async function storeState(opened: OpenedStore): Promise<SetupStatus["store"]> {
  const unavailable = (failure: StoreFailure) => ({ available: false as const, failure, help: storeFailureHelp(failure) });
  if ("failure" in opened) return unavailable(opened.failure);
  try {
    // A verdict rather than counts: the full numbers are on /setup, for the owner.
    const { accountsStored, coveredFrom, lastSync, staleAccounts } = await storeStatus(opened.store);
    return {
      available: true,
      accountsStored,
      ...(coveredFrom === undefined ? {} : { coveredFrom }),
      ...(lastSync === undefined ? {} : {
        lastSync: { finishedAt: new Date(lastSync.finishedAt).toISOString(), trigger: lastSync.trigger, problems: problemsOf(lastSync.errorCodes) },
      }),
      staleAccounts: staleAccounts.map(({ accountId, institution, syncedAt }) =>
        ({ accountId, institution, ...(syncedAt === undefined ? {} : { lastSyncedAt: new Date(syncedAt).toISOString() }) })),
    };
  } catch (error) {
    if (isStoreUnavailable(error)) return unavailable(error.failure);
    throw error;
  }
}

function providers(deps: SetupDeps): BankProvider[] {
  try {
    return deps.providers();
  } catch {
    throw new PublicError("A provider's configuration is invalid. Check the Worker secrets.", "configuration_invalid");
  }
}

/** How many fitting banks connect lists when the name picks none: one fitting exactly, or the only one. */
const BANK_CHOICES = 50;

/** The banks whose name contains `query`, in any case; all of them without one. */
function matchingBanks(names: string[], query: string | undefined): string[] {
  const needle = query?.toLocaleLowerCase();
  return needle === undefined ? names : names.filter((name) => name.toLocaleLowerCase().includes(needle));
}

/** The provider for a bank's country: one that names the country, else one that covers the rest. */
function providerFor(deps: SetupDeps, country: string): BankProvider {
  const configured = providers(deps);
  const provider = configured.find(({ countries }) => countries?.includes(country)) ??
    configured.find(({ countries }) => countries === undefined);
  if (provider === undefined) throw new PublicError(`This Worker connects no banks in ${country}.`, "not_supported");
  return provider;
}

/**
 * The provider that holds a connection, from the live connection lists. A provider that cannot
 * be read only matters when no other holds the connection: then its error is the answer.
 */
async function providerHolding(deps: SetupDeps, connectionId: string): Promise<{ provider: BankProvider; connection: SetupConnection }> {
  const listed = await Promise.allSettled(providers(deps).map(async (provider) =>
    ({ provider, connection: (await provider.setup.connections()).find((connection) => connection.connectionId === connectionId) })));
  for (const result of listed) {
    if (result.status === "fulfilled" && result.value.connection !== undefined) return { provider: result.value.provider, connection: result.value.connection };
  }
  const failed = listed.find((result) => result.status === "rejected");
  if (failed?.status === "rejected") throw failed.reason;
  throw new PublicError("No such connection. The status lists the connections and their IDs.", "unknown_session");
}

/** A sync task's state from its sync: its end, or undefined while it runs or cannot be told. */
function fromSync(sync: SyncState | { state: "unavailable" }): SyncTaskEnd | undefined {
  switch (sync.state) {
    case "complete":
      return { status: "completed", outcome: "synced" };
    case "skipped":
      return { status: "completed", outcome: "already_syncing" };
    case "failed":
      return { status: "completed", problem: "failed", error: sync.error };
    default:
      // running, other, unavailable, and not_found for a run the link started: the
      // Workflow keeps an instance for days, longer than the task lives.
      return undefined;
  }
}
