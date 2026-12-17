import { env } from "cloudflare:test";
import type { WorkflowEvent, WorkflowStep } from "cloudflare:workers";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AlertEnv } from "../src/alerts";
import type { AccountSummary, Transaction } from "../src/finance";
import type { PsuContext } from "../src/lib/psu";
import type { BankProvider } from "../src/providers/types";
import { bankRateLimited } from "../src/providers/shared";
import { StoreUnavailableError } from "../src/store/errors";
import type { CategoriseResult } from "../src/store/categorise";
import { MAX_CATEGORY_ROUNDS, runSyncWorkflow, type SyncDeps, type SyncParams } from "../src/store/sync-workflow";
import { TransactionStore } from "../src/store/transaction-store";

const KEY = "AQIDBAUGBwgJCgsMDQ4PEBESExQVFhcYGRobHB0eHyA=";
const store = () => new TransactionStore(env.FINANCE_DB as unknown as D1Database, KEY);
let counter = 0;

interface Bank {
  institution: string;
  accounts: string[];
  transactions?: (accountId: string) => Transaction[] | Error;
}

/** One provider holding `banks`; records what the sync asked of it. */
function provider(banks: Bank[]) {
  const seen = { psu: [] as PsuContext[], transactionReads: [] as string[], balanceReads: [] as string[] };
  const summary = (bank: Bank, accountId: string): AccountSummary =>
    ({ accountId, institution: bank.institution, country: "IT", currency: "EUR", cashAccountType: "current", name: "Holder Name" });
  const bankOf = (accountId: string) => banks.find(({ accounts }) => accounts.includes(accountId))!;
  const value: BankProvider = {
    name: "enable_banking",
    label: "EU banks",
    ownsAccountId: () => true,
    setup: { handle: async () => undefined, section: async () => "", connections: async () => [], remove: async () => undefined, startConnect: async () => "" },
    reader(psu) {
      seen.psu.push(psu);
      return {
        listAccounts: async () => banks.flatMap((bank) => bank.accounts.map((accountId) => summary(bank, accountId))),
        listAccountIds: async () => banks.flatMap(({ accounts }) => accounts),
        getBalances: async (accountId) => {
          seen.balanceReads.push(accountId!);
          const { institution } = bankOf(accountId!);
          return { balances: [{ accountId: accountId!, institution, country: "IT", amount: "4321.09", currency: "EUR", balanceType: "closing_booked" }], errors: [] };
        },
        listTransactions: async (accountId) => {
          seen.transactionReads.push(accountId);
          const answer = bankOf(accountId).transactions?.(accountId) ??
            [{ accountId, amount: "98.76", currency: "EUR", direction: "debit", status: "booked", transactionDate: "2026-11-20", counterparty: "Secret Payee" }];
          if (answer instanceof Error) throw answer;
          return { transactions: answer };
        },
        connectionStatuses: async () => banks.map(({ institution, accounts }) =>
          ({ institution, country: "IT", state: "active" as const, accountCount: accounts.length })),
      };
    },
  };
  return { value, seen };
}

/** Runs each step once, in place, and keeps what it returned: what Workflows would persist. */
function steps() {
  const ran: Array<{ name: string; result: unknown }> = [];
  const step = {
    do: async (name: string, configOrRun: unknown, maybeRun?: unknown) => {
      const run = (typeof configOrRun === "function" ? configOrRun : maybeRun) as () => Promise<unknown>;
      const result = await run();
      ran.push({ name, result });
      return result;
    },
    sleep: async (name: string, duration: unknown) => {
      ran.push({ name, result: duration });
    },
  } as unknown as Pick<WorkflowStep, "do" | "sleep">;
  return { step, ran, names: () => ran.map(({ name }) => name) };
}

function event(payload: SyncParams = {}, schedule = false): WorkflowEvent<SyncParams> {
  return {
    payload,
    timestamp: new Date(),
    instanceId: `test-${Date.now()}-${(counter += 1)}`,
    workflowName: "finance-sync",
    ...(schedule ? { schedule: { cron: "20 5,11,17,23 * * *", scheduledTime: Date.now() } } : {}),
  };
}

/** A categorising round's counts: nothing left unless said. */
function roundResult({ skipped = 0, samePayeesSkipped = 0, incomeSkipped = 0, merchantNamesSkipped = 0, stoppedBy }: {
  skipped?: number; samePayeesSkipped?: number; incomeSkipped?: number; merchantNamesSkipped?: number; stoppedBy?: CategoriseResult["stoppedBy"];
}): CategoriseResult {
  const counts = { payees: 0, due: 0, decided: 0, uncertain: 0, transfers: 0, failed: 0, skipped: 0 };
  return {
    ...counts, skipped, keptFirst: 0, unlogged: 0, unreadableDecisions: 0, searched: 0, searchFailed: 0,
    merchantNames: { due: 0, read: 0, failed: 0, skipped: merchantNamesSkipped },
    income: { ...counts, skipped: incomeSkipped, moneyBack: 0 },
    samePayees: { due: 0, decided: 0, same: 0, failed: 0, skipped: samePayeesSkipped },
    ...(stoppedBy === undefined ? {} : { stoppedBy }),
  };
}

let sent: Array<{ subject: string; text: string }>;
const alerts = (): AlertEnv => ({
  ALERT_EMAIL: { send: vi.fn(async (message) => { sent.push(message); return { messageId: "m" }; }) },
  ALERT_EMAIL_TO: "owner@x.test",
  ALERT_EMAIL_FROM: "alerts@finance.x.test",
  ALERT_LINK: "https://finance.test/setup",
  FINANCE_DB: env.FINANCE_DB,
});
const deps = (bankProvider: BankProvider, openStore: SyncDeps["openStore"] = async () => store()): SyncDeps =>
  ({ openStore, providers: () => [bankProvider], alerts: alerts() });

beforeEach(async () => {
  sent = [];
  // A slot left by an earlier test would make this one skip.
  await env.FINANCE_DB.prepare("DELETE FROM sync_lock").run();
});

describe("the sync Workflow", () => {
  it("syncs each provider in its own step, listing its banks once, and persists no bank data in step results", async () => {
    const { value, seen } = provider([
      { institution: "Intesa Sanpaolo", accounts: [`a-${counter}-1`] },
      { institution: "Revolut", accounts: [`a-${counter}-2`, `a-${counter}-3`] },
    ]);
    const { step, ran, names } = steps();
    const run = await runSyncWorkflow(deps(value), event(), step);

    expect(names()).toEqual(["take the sync slot", "sync enable_banking", "save the account list", "free the sync slot"]);
    // One reader for the whole provider: its accounts are listed once, not again per bank.
    expect(seen.psu).toHaveLength(1);
    expect(run).toMatchObject({ trigger: "manual", accountsSynced: 3, accountsFailed: 0, transactionsSaved: 3 });
    expect(seen.transactionReads).toHaveLength(3);
    expect(seen.balanceReads).toHaveLength(3);
    // Workflows keep every step result: no names, payees, amounts or institutions in them.
    const persisted = JSON.stringify(ran.map(({ result }) => result));
    for (const secret of ["Holder Name", "Secret Payee", "98.76", "4321.09", "Intesa", "Revolut"]) {
      expect(persisted).not.toContain(secret);
    }
    // What the tools read afterwards.
    const directory = await store().directory();
    expect(directory?.accounts.map(({ account }) => account.institution).sort()).toEqual(["Intesa Sanpaolo", "Revolut", "Revolut"]);
  });

  it("categorises payees from the stored copy after saving, keeping only counts", async () => {
    const { value } = provider([{ institution: "Revolut", accounts: [`a-${counter}-c`] }]);
    const run = vi.fn(async () => Response.json({ answers: { category: { type: "choice", choice: "shopping", probabilities: { shopping: 0.9 }, confidence: 0.9 } } }));
    const { step, ran, names } = steps();
    await runSyncWorkflow({ ...deps(value), ai: { gatewayId: "test-gateway", run, gateway: vi.fn(), websearch: vi.fn() } }, event(), step);

    expect(names()).toEqual(["take the sync slot", "sync enable_banking", "save the account list", "categorise payees", "free the sync slot"]);
    expect(run).toHaveBeenCalled();
    const categorised = ran.find(({ name }) => name === "categorise payees")!.result;
    expect(categorised).toMatchObject({ result: { failed: 0 } });
    expect(JSON.stringify(categorised)).not.toMatch(/Secret Payee|shopping/);
  });

  it("keeps categorising after a cool-down while the call cap left payees undecided", async () => {
    const { value } = provider([{ institution: "Revolut", accounts: [`a-${counter}-r`] }]);
    const left = [40, 3, 0];
    const categorise = vi.fn(async () => roundResult({ skipped: left.shift()! }));
    const { step, ran, names } = steps();
    await runSyncWorkflow({ ...deps(value), ai: { gatewayId: "test-gateway", run: vi.fn(), gateway: vi.fn(), websearch: vi.fn() }, categorise }, event(), step);

    expect(categorise).toHaveBeenCalledTimes(3);
    expect(names()).toEqual([
      "take the sync slot", "sync enable_banking", "save the account list",
      "categorise payees", "cool down before categorising again (round 2)", "categorise payees (round 2)",
      "cool down before categorising again (round 3)", "categorise payees (round 3)", "free the sync slot",
    ]);
    expect(ran.find(({ name }) => name.startsWith("cool down"))!.result).toBe("1 minute");
  });

  it("waits out a rate limit but stops when the gateway is out of credit or rounds run out", async () => {
    const run = async (results: CategoriseResult[]) => {
      const { value } = provider([{ institution: "Revolut", accounts: [`a-${counter}-s`] }]);
      const categorise = vi.fn(async () => results.shift() ?? roundResult({ skipped: 1 }));
      await runSyncWorkflow({ ...deps(value), ai: { gatewayId: "test-gateway", run: vi.fn(), gateway: vi.fn(), websearch: vi.fn() }, categorise }, event(), steps().step);
      return categorise.mock.calls.length;
    };
    expect(await run([roundResult({ skipped: 5, stoppedBy: "gateway_refused:429" }), roundResult({ skipped: 0 })])).toBe(2);
    expect(await run([roundResult({ skipped: 5, stoppedBy: "gateway_refused:402" })])).toBe(1);
    expect(await run([roundResult({ skipped: 5, stoppedBy: "store_unavailable" })])).toBe(1);
    // A database hiccup passes: the next round tries the store again.
    expect(await run([roundResult({ skipped: 5, stoppedBy: "store_unavailable:database_error" }), roundResult({})])).toBe(2);
    // Every kind of question left unasked counts.
    expect(await run([roundResult({ samePayeesSkipped: 2 }), roundResult({})])).toBe(2);
    expect(await run([roundResult({ incomeSkipped: 2 }), roundResult({})])).toBe(2);
    expect(await run([roundResult({ merchantNamesSkipped: 2 }), roundResult({})])).toBe(2);
    // A rate limit with nothing left needs no other round.
    expect(await run([roundResult({ stoppedBy: "gateway_refused:429" })])).toBe(1);
    // Never more than MAX_CATEGORY_ROUNDS, however much is left.
    expect(await run([])).toBe(MAX_CATEGORY_ROUNDS);
  });

  it("keeps the sync slot through the rounds, and stops them once another sync has it", async () => {
    const { value } = provider([{ institution: "Revolut", accounts: [`a-${counter}-l`] }]);
    const run = event();
    const holder = async () => (await env.FINANCE_DB.prepare("SELECT holder, expires_at FROM sync_lock").first<{ holder: string; expires_at: number }>());
    const categorise = vi.fn(async () => {
      if (categorise.mock.calls.length === 1) {
        // Each round renews the slot it holds.
        expect(await holder()).toMatchObject({ holder: run.instanceId });
        expect((await holder())!.expires_at).toBeGreaterThan(Date.now() + 60 * 60 * 1000);
        // Then another sync takes it, as if this one had outlasted it.
        await env.FINANCE_DB.prepare("UPDATE sync_lock SET holder = 'other', expires_at = ?").bind(Date.now() + 3_600_000).run();
      }
      return roundResult({ skipped: 5 });
    });
    const { step, names } = steps();
    await runSyncWorkflow({ ...deps(value), ai: { gatewayId: "test-gateway", run: vi.fn(), gateway: vi.fn(), websearch: vi.fn() }, categorise }, run, step);
    expect(categorise).toHaveBeenCalledTimes(1);
    expect(names().filter((name) => name.startsWith("categorise payees"))).toEqual(["categorise payees", "categorise payees (round 2)"]);
    // The other sync's slot stays its own.
    expect(await holder()).toMatchObject({ holder: "other" });
  });

  it("reports a later round's failure or refusal on a scheduled run, and still frees the slot", async () => {
    const scheduledRun = async (round2: "throws" | CategoriseResult) => {
      sent = [];
      const { value } = provider([{ institution: "Revolut", accounts: [`a-${counter}-x`] }]);
      const { step, names } = steps();
      const categorise = vi.fn(async () => {
        if (categorise.mock.calls.length === 1) return roundResult({ skipped: 5 });
        if (round2 === "throws") throw new Error("Workers AI down");
        return round2;
      });
      const result = await runSyncWorkflow({ ...deps(value), ai: { gatewayId: "test-gateway", run: vi.fn(), gateway: vi.fn(), websearch: vi.fn() }, categorise }, event({}, true), step);
      expect(result).toMatchObject({ accountsSynced: 1 });
      expect(names()).toContain("free the sync slot");
      return sent.map(({ text }) => text).join("\n");
    };
    expect(await scheduledRun("throws")).toContain("failed");
    expect(await scheduledRun(roundResult({ skipped: 5, stoppedBy: "gateway_refused:402" }))).toContain("out of credit");
  });

  it("never fails a sync because categorising failed", async () => {
    const { value } = provider([{ institution: "Revolut", accounts: [`a-${counter}-f`] }]);
    const { step, names } = steps();
    const failing = {
      do: (name: string, config: unknown, work: unknown) =>
        name === "categorise payees" ? Promise.reject(new Error("Workers AI down")) : step.do(name, config as never, work as never),
      sleep: step.sleep,
    } as unknown as Pick<WorkflowStep, "do" | "sleep">;
    const run = await runSyncWorkflow({ ...deps(value), ai: { gatewayId: "test-gateway", run: vi.fn(), gateway: vi.fn(), websearch: vi.fn() } }, event(), failing);
    expect(run).toMatchObject({ accountsSynced: 1, accountsFailed: 0 });
    expect(names()).toContain("free the sync slot");
  });

  it("stops one bank after a rate limit and still saves the others", async () => {
    const limited = `rl-${counter}`;
    const { value, seen } = provider([
      { institution: "Limited Bank", accounts: [limited, `${limited}-b`], transactions: () => bankRateLimited() },
      { institution: "Fine Bank", accounts: [`ok-${counter}`] },
    ]);
    const run = await runSyncWorkflow(deps(value), event(), steps().step);
    expect(run).toMatchObject({ accountsSynced: 1, accountsFailed: 2 });
    expect(seen.transactionReads.filter((id) => id.startsWith(limited))).toEqual([limited]);
  });

  it("gives Sync now the owner's PSU context, sealed in the instance parameters", async () => {
    const { value, seen } = provider([{ institution: "Psu Bank", accounts: [`p-${counter}`] }]);
    const run = event();
    const psu = { ipAddress: "203.0.113.7", userAgent: "Owner Browser" };
    const sealed = await store().sealFor(run.instanceId, "psu", psu);
    expect(sealed).not.toContain("203.0.113.7");
    await runSyncWorkflow(deps(value), { ...run, payload: { psu: sealed } }, steps().step);
    expect(seen.psu.every((context) => context.ipAddress === "203.0.113.7")).toBe(true);
    // Sealed for that instance only.
    await expect(store().openFor(`${run.instanceId}-other`, "psu", sealed)).rejects.toThrow();
    await expect(store().openFor(run.instanceId, "plan", sealed)).rejects.toThrow();
  });

  it("does nothing while another sync holds the slot", async () => {
    expect(await store().acquireSyncLock("someone-else", Date.now(), 60_000)).toBe(true);
    const { value, seen } = provider([{ institution: "Busy Bank", accounts: [`b-${counter}`] }]);
    const { step, names } = steps();
    expect(await runSyncWorkflow(deps(value), event(), step)).toEqual({ skipped: "another_sync_running" });
    expect(names()).toEqual(["take the sync slot"]);
    expect(seen.transactionReads).toHaveLength(0);
    // A slot that expired is free again.
    expect(await store().acquireSyncLock("next", Date.now() + 120_000, 60_000)).toBe(true);
  });

  it("reads the full history on Sync now after a connect, and never on the schedule", async () => {
    const windows: string[] = [];
    const account = `f-${counter}`;
    const { value } = provider([{ institution: "Full Bank", accounts: [account] }]);
    const reader = value.reader.bind(value);
    value.reader = (psu) => {
      const inner = reader(psu);
      return { ...inner, listTransactions: async (id, query) => { windows.push(query.dateFrom!); return inner.listTransactions(id, query); } };
    };
    await runSyncWorkflow(deps(value), event(), steps().step); // first sync: backfill (no coverage yet)
    await runSyncWorkflow(deps(value), event({ full: true }, true), steps().step); // scheduled: full is ignored
    await runSyncWorkflow(deps(value), event({ full: true }), steps().step); // Sync now after a connect
    const [backfill, scheduled, full] = windows;
    expect(scheduled! > backfill!).toBe(true);
    expect(full).toBe(backfill);
  });

  it("alerts the owner about an account never synced, but not about a rate limit on an up-to-date one", async () => {
    let limited = true;
    const account = `e-${counter}`;
    const { value } = provider([{ institution: "Erroring Bank", accounts: [account],
      transactions: (id) => (limited ? bankRateLimited() : [{ accountId: id, amount: "1.00", currency: "EUR", direction: "debit", status: "booked", transactionDate: "2026-11-20" }]) }]);
    const { step, names } = steps();
    await runSyncWorkflow(deps(value), event({}, true), step);
    expect(names()).toContain("alert: stale accounts and connections");
    const first = sent.find(({ subject }) => subject.includes("not synced for over 24 hours"));
    expect(first?.text).toContain("Erroring Bank: never synced");
    expect(sent.every(({ text }) => !/\d+\.\d{2}/.test(text))).toBe(true);

    // Once synced, a run that hits the bank's rate limit is no news: the next run catches up.
    limited = false;
    await runSyncWorkflow(deps(value), event(), steps().step);
    limited = true;
    sent = [];
    await env.FINANCE_DB.prepare("DELETE FROM store_meta WHERE name LIKE 'alert:%'").run();
    await runSyncWorkflow(deps(value), event({}, true), steps().step);
    expect(sent.filter(({ subject }) => subject.includes("not synced"))).toEqual([]);
  });

  it("stops without retrying when the store is broken, and says so on a scheduled run", async () => {
    const { value, seen } = provider([{ institution: "Any Bank", accounts: [`x-${counter}`] }]);
    const { step, names } = steps();
    const broken = async (): Promise<TransactionStore> => { throw new StoreUnavailableError("key_mismatch"); };
    await expect(runSyncWorkflow(deps(value, broken), event({}, true), step))
      .rejects.toMatchObject({ name: "store_unavailable:key_mismatch" });
    expect(names()).toEqual(["alert: sync failed"]);
    expect(seen.transactionReads).toHaveLength(0);
    expect(sent.some(({ text }) => text.includes("store_unavailable:key_mismatch"))).toBe(true);
  });

  it("alerts on a scheduled run when the database stays down, and never reads a bank", async () => {
    const { value, seen } = provider([{ institution: "Down Bank", accounts: [`d-${counter}`] }]);
    const { step, names } = steps();
    const down = async (): Promise<TransactionStore> => { throw new StoreUnavailableError("database_error"); };
    await expect(runSyncWorkflow(deps(value, down), event({}, true), step)).rejects.toMatchObject({ failure: "database_error" });
    expect(names()).toEqual(["alert: sync failed"]);
    expect(seen.transactionReads).toHaveLength(0);
  });

  it("syncs as of when the run was due, not the instance's timestamp", async () => {
    const account = `t-${counter}`;
    const { value } = provider([{ institution: "Timely Bank", accounts: [account] }]);
    const due = Date.parse("2026-11-29T17:20:00.000Z");
    // Cloudflare's timestamp on a scheduled instance can be hours or days old.
    const stale = { ...event({}, true), timestamp: new Date("2026-11-01T00:00:00.000Z"), schedule: { cron: "20 5,11,17,23 * * *", scheduledTime: due } };
    const run = await runSyncWorkflow(deps(value), stale, steps().step);
    expect(run).toMatchObject({ startedAt: due });
    expect((await store().coverage(account))?.to).toBe("2026-11-29");
    // Sync now carries the moment it was pressed.
    const pressed = Date.parse("2026-11-30T08:00:00.000Z");
    const manual = await runSyncWorkflow(deps(value), { ...event({ requestedAt: pressed }), timestamp: new Date("2026-11-01T00:00:00.000Z") }, steps().step);
    expect(manual).toMatchObject({ startedAt: pressed });
    expect((await store().coverage(account))?.to).toBe("2026-11-30");
  });
});
