import { afterEach, describe, expect, it, vi } from "vitest";
import { setupActions } from "../src/setup-actions";
import { FLOW_TTL_MS, LINK_TTL_MS, SetupFlows } from "../src/setup-flows";
import type { BankProvider, ProviderSetup, RecordStore } from "../src/providers/types";
import type { SyncParams } from "../src/store/sync-workflow";
import { PublicError } from "../src/errors";
import type { OpenedStore } from "../src/store/binding";
import { StoreUnavailableError } from "../src/store/errors";
import type { TransactionStore } from "../src/store/transaction-store";

// Setup state kept in D1 rather than cookies: bank authorizations in progress and the
// one-time links the tools hand out, and the setup actions that create them.

function memoryRecords(): RecordStore & { map: Map<string, string> } {
  const map = new Map<string, string>();
  return {
    map,
    get: async (name) => map.get(name) ?? null,
    put: async (name, value) => void map.set(name, value),
    delete: async (name) => void map.delete(name),
    take: async (name) => {
      const value = map.get(name) ?? null;
      map.delete(name);
      return value;
    },
    list: async (prefix, limit) => [...map].filter(([name]) => name.startsWith(prefix)).slice(0, limit).map(([name, value]) => ({ name, value })),
  };
}

afterEach(() => {
  vi.useRealTimers();
});

function clock(start = Date.parse("2026-08-30T12:00:00Z")) {
  let now = start;
  return { now: () => now, advance: (ms: number) => { now += ms; } };
}

describe("bank authorizations in progress", () => {
  it("are taken once, by the provider that started them", async () => {
    const flows = new SetupFlows(memoryRecords());
    const state = await flows.start("truelayer", ["verifier"], "link");
    await expect(flows.take(state, "enable_banking")).rejects.toMatchObject({ code: "invalid_state" });

    const other = await flows.start("truelayer", ["verifier"], "link");
    expect(await flows.take(other, "truelayer")).toEqual({ fields: ["verifier"], returnTo: "link" });
    await expect(flows.take(other, "truelayer")).rejects.toMatchObject({ code: "invalid_state" });
    await expect(flows.take("not-a-state", "truelayer")).rejects.toMatchObject({ code: "invalid_state" });
  });

  it("work until the moment they expire, and not after", async () => {
    const time = clock();
    const flows = new SetupFlows(memoryRecords(), time.now);
    const live = await flows.start("enable_banking", ["a"], "setup");
    const late = await flows.start("enable_banking", [], "setup");
    time.advance(FLOW_TTL_MS - 1);
    expect(await flows.take(live, "enable_banking")).toEqual({ fields: ["a"], returnTo: "setup" });
    time.advance(1);
    await expect(flows.take(late, "enable_banking")).rejects.toMatchObject({ code: "invalid_state" });
  });

  it("clear expired flows and links when another starts, and keep live ones", async () => {
    const records = memoryRecords();
    const time = clock();
    const flows = new SetupFlows(records, time.now);
    await flows.start("enable_banking", [], "setup");
    await flows.createLink({ action: "sync", full: false });
    time.advance(LINK_TTL_MS);
    // Both above have expired; these two are live when the next start prunes.
    const liveFlow = await flows.start("truelayer", ["verifier"], "link");
    const liveLink = await flows.createLink({ action: "sync", full: true });
    await flows.start("enable_banking", [], "setup");
    expect(records.map.size).toBe(3);
    expect(await flows.take(liveFlow, "truelayer")).toMatchObject({ fields: ["verifier"] });
    expect(await flows.useLink(liveLink.token)).toEqual({ action: "sync", full: true });
  });
});

describe("one-time links", () => {
  it("work once, before they expire, and only their hash is stored", async () => {
    const records = memoryRecords();
    const time = clock();
    const flows = new SetupFlows(records, time.now);
    const { token, expiresAt } = await flows.createLink({ action: "sync", full: true });
    expect(expiresAt).toBe(new Date(time.now() + LINK_TTL_MS).toISOString());
    expect([...records.map.keys()].join()).not.toContain(token);
    expect([...records.map.values()].join()).not.toContain(token);

    expect(await flows.useLink(token)).toEqual({ action: "sync", full: true });
    expect(await flows.useLink(token)).toBeUndefined();

    const late = await flows.createLink({ action: "sync", full: false });
    time.advance(LINK_TTL_MS);
    expect(await flows.useLink(late.token)).toBeUndefined();
    expect(await flows.useLink("../../setup")).toBeUndefined();
  });
});

describe("setup actions", () => {
  function euProvider(): BankProvider {
    const setup: ProviderSetup = {
      handle: async () => undefined,
      section: async () => "",
      startConnect: async () => "https://bank.example/auth",
      connections: async () => [],
      remove: async () => undefined,
    };
    return { name: "enable_banking", label: "EU banks", ownsAccountId: () => true, reader: () => { throw new Error("not read"); }, setup };
  }

  function actions({ providers = () => [euProvider()], opened = { failure: "key_missing" } }: {
    providers?: () => BankProvider[];
    opened?: OpenedStore;
  } = {}) {
    const flows = new SetupFlows(memoryRecords());
    return {
      flows,
      setup: setupActions({
        origin: "https://finance.test",
        providers,
        flows,
        opened,
        alerts: {},
        workflow: { create: async () => { throw new Error("no sync while the store is unavailable"); } } as unknown as Workflow<SyncParams>,
      }),
    };
  }

  it("picks the provider itself: by country to connect, by the connection to renew or remove", async () => {
    const removed: string[] = [];
    const euBanks: BankProvider = { ...euProvider(), setup: { ...euProvider().setup,
      institutions: async () => ["Intesa Sanpaolo", "Intesa Sanpaolo Private Banking", "Fineco"],
      connections: async () => [
        { provider: "enable_banking", connectionId: "eb-1", institution: "Fineco", country: "IT", psuType: "personal", state: "expired" },
        { provider: "enable_banking", connectionId: "eb-2", state: "expired" },
      ],
      remove: async (id) => { removed.push(`eu:${id}`); } } };
    const ukBanks: BankProvider = { ...euProvider(), name: "truelayer", label: "UK banks", countries: ["GB"], setup: { ...euProvider().setup,
      connections: async () => [{ provider: "truelayer", connectionId: "tl-1", state: "active" }],
      remove: async (id) => { removed.push(`uk:${id}`); } } };
    const { flows, setup } = actions({ providers: () => [euBanks, ukBanks] });

    // A UK bank goes to the UK provider, with no bank name needed.
    const uKLink = await setup.connect({ country: "GB" });
    expect(uKLink).toMatchObject({ result: "link", link: expect.stringMatching(/^https:\/\/finance\.test\/link\/[A-Za-z0-9_-]{43}$/) });
    expect(await flows.useLink(uKLink.link!.split("/").at(-1)!)).toMatchObject({ action: "connect", provider: "truelayer" });
    // Any other country goes to the provider that covers the rest, which matches the name.
    expect(await setup.connect({ country: "IT", bank: "intesa" })).toEqual({ result: "choose_bank", banks: ["Intesa Sanpaolo", "Intesa Sanpaolo Private Banking"], total: 2 });
    const linked = async (result: { link?: string | undefined }) => flows.useLink(result.link!.split("/").at(-1)!);
    expect(await linked(await setup.connect({ country: "IT", bank: "fineco" })))
      .toEqual({ action: "connect", provider: "enable_banking", institution: "Fineco", country: "IT", psuType: "personal" });
    expect(await setup.banks({ country: "IT", psuType: "personal", query: "SANPAOLO" })).toEqual(["Intesa Sanpaolo", "Intesa Sanpaolo Private Banking"]);
    await expect(setup.connect({ country: "IT" })).rejects.toMatchObject({ code: "invalid_request" });

    // Renewing and removing find the provider that holds the connection.
    // Renewing asks the same bank again: by its recorded details where the provider lists
    // banks, on the provider's own page elsewhere.
    expect(await linked(await setup.renewLink("tl-1"))).toEqual({ action: "connect", provider: "truelayer", replaces: "tl-1" });
    expect(await linked(await setup.renewLink("eb-1")))
      .toEqual({ action: "connect", provider: "enable_banking", institution: "Fineco", country: "IT", psuType: "personal", replaces: "eb-1" });
    await expect(setup.renewLink("eb-2")).rejects.toMatchObject({ code: "connection_incomplete" });
    await setup.removeConnection("eb-1");
    expect(removed).toEqual(["eu:eb-1"]);
    await expect(setup.renewLink("nobody")).rejects.toMatchObject({ code: "unknown_session" });
    await expect(setup.banks({ country: "GB", psuType: "personal" })).rejects.toMatchObject({ code: "not_supported" });
  });

  /** Setup actions over a stand-in sync Workflow whose instances the test sets. */
  function syncTasks(records = memoryRecords()) {
    const instances = new Map<string, { status: Record<string, unknown>; params: SyncParams }>();
    const workflowState = { lookupFails: false, createFails: false };
    const workflow = {
      create: async ({ id, params }: { id: string; params: SyncParams }) => {
        if (workflowState.createFails) throw new Error("Workflows refused the instance");
        instances.set(id, { status: { status: "running" }, params });
        return {};
      },
      get: async (id: string) => {
        if (workflowState.lookupFails) throw new Error("Workflows unavailable");
        const instance = instances.get(id);
        if (instance === undefined) throw new Error("(instance.not_found) Instance does not exist");
        return { status: async () => instance.status };
      },
    } as unknown as Workflow<SyncParams>;
    const flows = new SetupFlows(records);
    const setup = setupActions({
      origin: "https://finance.test",
      providers: () => [euProvider()],
      flows,
      opened: { store: { sealFor: async () => "sealed" } as unknown as TransactionStore },
      alerts: {},
      workflow,
    });
    const state = async (taskId: string) => (await setup.syncTaskState(taskId))!.state;
    /** Opens a waiting task's link, as the owner would; returns the run it started. */
    const open = async (taskId: string) => {
      const waiting = await state(taskId) as { link: string };
      const { redirect } = (await setup.followLink(waiting.link.split("/").at(-1)!, {}))!;
      return new URLSearchParams(redirect.split("?")[1]).get("sync")!;
    };
    return { setup, flows, records, instances, workflowState, state, open };
  }

  it("follows a sync task's run to how it ended", async () => {
    const { setup, flows, instances, workflowState, state, open } = syncTasks();

    // Before the link is opened, no Workflow lookup decides anything.
    workflowState.lookupFails = true;
    const { taskId } = await setup.syncTask(true);
    expect(await state(taskId)).toMatchObject({ status: "input_required" });
    const runId = await open(taskId);
    // The sync starts under the task's run, with what the task asked for.
    expect(instances.get(runId)?.params).toMatchObject({ full: true });
    // Started: a lookup that fails is still syncing, not "not started".
    expect(await state(taskId)).toEqual({ status: "working", waitingFor: "sync" });
    workflowState.lookupFails = false;
    expect(await state(taskId)).toEqual({ status: "working", waitingFor: "sync" });
    // A run that found another sync running ends as already_syncing, and stays that way.
    instances.get(runId)!.status = { status: "complete", output: { skipped: "another_sync_running" } };
    expect(await state(taskId)).toEqual({ status: "completed", outcome: "already_syncing" });
    instances.get(runId)!.status = { status: "errored", error: { name: "SyncError" } };
    expect(await state(taskId)).toEqual({ status: "completed", outcome: "already_syncing" });

    // A run that errors ends as failed, with its error cut to what the task stores.
    const second = await setup.syncTask(false);
    const secondRun = await open(second.taskId);
    expect(instances.get(secondRun)?.params).toMatchObject({ full: false });
    instances.get(secondRun)!.status = { status: "errored", error: { name: "E".repeat(150) } };
    expect(await state(second.taskId)).toEqual({ status: "completed", problem: "failed", error: "E".repeat(100) });
    expect(await state(second.taskId)).toEqual({ status: "completed", problem: "failed", error: "E".repeat(100) });

    // A link whose sync could not start ends its task, rather than leaving it waiting.
    workflowState.createFails = true;
    const third = await setup.syncTask(false);
    await expect(open(third.taskId)).rejects.toThrow();
    expect(await state(third.taskId)).toEqual({ status: "completed", problem: "failed", error: "start_failed" });
    // Making new tasks clears only expired records: the first task is still there.
    expect(await flows.syncTask(taskId)).toBeDefined();
  });

  it("lets a link the owner opened first win over a cancel or a decline", async () => {
    const { setup, state, open } = syncTasks();
    const { taskId } = await setup.syncTask(false);
    await open(taskId);
    expect(await setup.cancelSyncTask(taskId)).toBe(true);
    expect(await setup.answerSyncTask(taskId, "decline")).toBe(true);
    expect(await state(taskId)).toEqual({ status: "working", waitingFor: "sync" });

    // A cancel while the client waits for the owner stops the link.
    const second = await setup.syncTask(false);
    const link = (await state(second.taskId) as { link: string }).link;
    await setup.answerSyncTask(second.taskId, "accept");
    expect(await state(second.taskId)).toEqual({ status: "working", waitingFor: "link" });
    // The request is answered once: a later decline changes nothing.
    expect(await setup.answerSyncTask(second.taskId, "decline")).toBe(true);
    expect(await state(second.taskId)).toEqual({ status: "working", waitingFor: "link" });
    await setup.cancelSyncTask(second.taskId);
    expect(await state(second.taskId)).toEqual({ status: "cancelled" });
    expect(await setup.followLink(link.split("/").at(-1)!, {})).toBeUndefined();
    // Unknown tasks are said to be unknown.
    expect(await setup.cancelSyncTask("A".repeat(43))).toBe(false);
    expect(await setup.answerSyncTask("A".repeat(43), "decline")).toBe(false);
  });

  it("asks the Workflow before saying the link was not opened in time", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    // Recording what the link did fails: the Workflow still knows it started the sync.
    const records = memoryRecords();
    const put = records.put;
    records.put = async (name, value) => {
      if (name.startsWith("setup-task-run-v1:")) throw new Error("D1 unavailable");
      return put(name, value);
    };
    const { setup, instances, workflowState, state, open } = syncTasks(records);
    const { taskId } = await setup.syncTask(false);
    const runId = await open(taskId);
    vi.setSystemTime(Date.now() + LINK_TTL_MS + 30_000);
    // Just past its expiry, a link may still be starting the sync.
    expect(await state(taskId)).toEqual({ status: "working", waitingFor: "link" });
    vi.setSystemTime(Date.now() + 60_000);
    expect(await state(taskId)).toEqual({ status: "working", waitingFor: "sync" });
    instances.get(runId)!.status = { status: "complete" };
    expect(await state(taskId)).toEqual({ status: "completed", outcome: "synced" });

    // A lookup that fails does not end a task as "not opened"; one that finds nothing does.
    const second = await setup.syncTask(false);
    vi.setSystemTime(Date.now() + LINK_TTL_MS + 90_000);
    workflowState.lookupFails = true;
    expect(await state(second.taskId)).toEqual({ status: "working", waitingFor: "link" });
    workflowState.lookupFails = false;
    expect(await state(second.taskId)).toEqual({ status: "completed", problem: "link_expired" });
  });

  it("starts no sync while the stored history is unavailable, and says why in the status", async () => {
    const { setup } = actions();
    await expect(setup.syncLink(false)).rejects.toMatchObject({ code: "store_unavailable" });
    await expect(setup.startSync({}, false)).rejects.toMatchObject({ code: "store_unavailable" });
    expect(await setup.status()).toMatchObject({
      store: { available: false, failure: "key_missing" },
      providerConfiguration: "valid",
      setupPage: "https://finance.test/setup",
    });
  });

  it("reports invalid provider secrets and a store that fails to read, rather than hiding them", async () => {
    const unreadable = { view: async () => { throw new StoreUnavailableError("row_unreadable"); }, lastRun: async () => undefined };
    const { setup } = actions({
      providers: () => { throw new Error("TOKEN_ENCRYPTION_KEY must be base64."); },
      opened: { store: unreadable as unknown as TransactionStore },
    });
    expect(await setup.status()).toMatchObject({
      store: { available: false, failure: "row_unreadable" },
      providerConfiguration: "invalid",
      providers: [{ configured: false }, { configured: false }],
    });
  });

  it("lists the connections it can read when one provider fails", async () => {
    const failing: BankProvider = { ...euProvider(), name: "truelayer", setup: { ...euProvider().setup, connections: async () => { throw new PublicError("Down.", "provider_timeout"); } } };
    const working: BankProvider = { ...euProvider(), setup: { ...euProvider().setup, connections: async () => [{ provider: "enable_banking", connectionId: "c-1", state: "active" }] } };
    const { setup } = actions({ providers: () => [working, failing] });
    expect(await setup.connections()).toEqual({
      connections: [{ provider: "enable_banking", connectionId: "c-1", state: "active" }],
      errors: [{ banks: "EU banks", code: "provider_timeout" }],
    });
  });

  it("lists each connection's accounts from the last sync, so two logins to one bank can be told apart", async () => {
    const starling = (connectionId: string, connectedAt: string) => ({ provider: "truelayer", connectionId, institution: "Starling", state: "active" as const, connectedAt });
    const trueLayer: BankProvider = { ...euProvider(), name: "truelayer", setup: { ...euProvider().setup,
      connections: async () => [starling("tl-old", "2026-11-19"), starling("tl-new", "2026-11-28"), starling("tl-unsynced", "2026-12-06")] } };
    const account = (accountId: string, connectionId: string | undefined, product: string, nickname?: string) => ({ provider: "truelayer", storageId: accountId,
      account: { accountId, institution: "Starling", country: "GB", currency: "GBP", cashAccountType: "current" as const, product, name: "Holder",
        ...(connectionId === undefined ? {} : { connectionId }), ...(nickname === undefined ? {} : { nickname }) } });
    // As a view gives it: with the owner's names.
    const directory = { accounts: [account("tl-a-1", "tl-old", "Personal"), account("tl-a-2", "tl-new", "Joint", "Shared"), account("tl-a-3", undefined, "Old sync")], connections: [], savedAt: 1 };
    const store = { view: async () => ({ directory }) } as unknown as TransactionStore;
    const { setup } = actions({ providers: () => [trueLayer], opened: { store } });
    const { connections } = await setup.connections();
    expect(connections.map(({ connectionId, accounts }) => [connectionId, accounts])).toEqual([
      ["tl-old", [{ accountId: "tl-a-1", currency: "GBP", cashAccountType: "current", product: "Personal" }]],
      ["tl-new", [{ accountId: "tl-a-2", currency: "GBP", cashAccountType: "current", product: "Joint", nickname: "Shared" }]],
      ["tl-unsynced", []],
    ]);

    // Without a readable store the connections still list, without accounts.
    const unreadable = { view: async () => { throw new StoreUnavailableError("row_unreadable"); } } as unknown as TransactionStore;
    const { setup: degraded } = actions({ providers: () => [trueLayer], opened: { store: unreadable } });
    expect((await degraded.connections()).connections.every((connection) => !("accounts" in connection))).toBe(true);
  });
});
