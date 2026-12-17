import { createExecutionContext, env, introspectWorkflow } from "cloudflare:test";
import { exportPKCS8, generateKeyPair } from "jose";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Transaction } from "../src/finance";
import worker from "../src/index";
import { z } from "zod";
import { API_OPERATIONS, MCP_OPERATIONS } from "../src/operations";
import { TransactionStore } from "../src/store/transaction-store";

// The JSON API: every MCP tool as a route with the same answer, plus setup as data.

const TODAY = "2026-08-30";
const SYNCED_AT = Date.parse("2026-08-30T06:20:00.000Z");
const INTESA = "11111111-1111-4111-8111-111111111111";
const MCP_PROTOCOL_VERSION = "2026-07-28";

type WorkerEnv = Env & Record<string, unknown>;

afterEach(() => {
  vi.useRealTimers();
});

function fetchWorker(request: Request, workerEnv: WorkerEnv = env as WorkerEnv): Promise<Response> {
  const context = createExecutionContext();
  Object.defineProperty(context, "access", { value: { aud: "local-test-access" } });
  return worker.fetch(request as Parameters<typeof worker.fetch>[0], workerEnv as Env, context);
}

function api(path: string, init: RequestInit = {}, workerEnv?: WorkerEnv): Promise<Response> {
  return fetchWorker(new Request(`https://finance.test/api/v1${path}`, init), workerEnv);
}

function json(method: string, body: unknown): RequestInit {
  return { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) };
}

async function callTool(name: string, args: Record<string, unknown>, workerEnv?: WorkerEnv): Promise<unknown> {
  const result = await toolResult(name, args, workerEnv);
  expect(result.isError, result.content[0]?.text).toBeUndefined();
  return result.structuredContent;
}

async function toolResult(name: string, args: Record<string, unknown>, workerEnv?: WorkerEnv): Promise<{ isError?: boolean; structuredContent: unknown; content: Array<{ text: string }> }> {
  const response = await fetchWorker(new Request("https://finance.test/mcp", {
    method: "POST",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/json",
      "MCP-Protocol-Version": MCP_PROTOCOL_VERSION,
      "Mcp-Method": "tools/call",
      "Mcp-Name": name,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name,
        arguments: args,
        _meta: {
          "io.modelcontextprotocol/protocolVersion": MCP_PROTOCOL_VERSION,
          "io.modelcontextprotocol/clientInfo": { name: "api-parity-test", version: "1.0.0" },
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
    }),
  }), workerEnv);
  return ((await response.json()) as { result: { isError?: boolean; structuredContent: unknown; content: Array<{ text: string }> } }).result;
}

let seedRun = 0;

/** One synced account with a few payments, as a sync on TODAY would leave it. */
async function seed(transactions: Array<Partial<Transaction>>): Promise<void> {
  const store = new TransactionStore(env.FINANCE_DB as unknown as D1Database, env.STORE_ENCRYPTION_KEY as string);
  seedRun += 1;
  const storageId = `api${seedRun}-${INTESA}`;
  await store.save(storageId, { dateFrom: "2026-01-01", dateTo: TODAY }, transactions.map((fields): Transaction => ({
    accountId: INTESA, amount: "1.00", currency: "EUR", direction: "debit", status: "booked", ...fields,
  })), { complete: true, now: SYNCED_AT });
  await store.saveDirectory({
    accounts: [{ provider: "enable_banking", storageId, account: { accountId: INTESA, institution: "Intesa Sanpaolo", country: "IT", currency: "EUR", cashAccountType: "current" } }],
    connections: [{ provider: "enable_banking", institution: "Intesa Sanpaolo", country: "IT", state: "active" }],
    savedAt: SYNCED_AT,
  });
}

function onToday(): void {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(`${TODAY}T12:00:00.000Z`));
}

describe("API parity with the MCP tools", () => {
  it("offers every route over MCP too, as the same tool or a finance_setup action", async () => {
    // What the app can do, an MCP client can do (docs/api-to-mcp.md, "App and MCP"). Routes
    // whose operation is not an MCP tool are listed here with the tool and action that do it.
    const equivalents: Record<string, [tool: string, action?: string]> = {
      "GET /api/v1/connections": ["finance_get_status"],
      "PUT /api/v1/accounts/{accountId}/name": ["finance_setup", "name_account"],
      "GET /api/v1/banks": ["finance_setup", "connect"],
      "POST /api/v1/connections/link": ["finance_setup", "connect"],
      "POST /api/v1/connections/{connectionId}/link": ["finance_setup", "renew"],
      "DELETE /api/v1/connections/{connectionId}": ["finance_setup", "remove"],
      // Sync now over MCP is a link the owner opens: the banks must see them present.
      "POST /api/v1/sync/link": ["finance_setup", "sync"],
      "POST /api/v1/sync": ["finance_setup", "sync"],
      // How the run went: the last sync in finance_get_status.
      "GET /api/v1/sync/{id}": ["finance_get_status"],
      // The whole history at once, for the app's own copy; a model pages it with the list.
      "GET /api/v1/snapshot": ["finance_list_transactions"],
      // Both payee lists from one read, for the app; a model asks for the list it needs.
      "GET /api/v1/payees/lists": ["finance_list_payee_categories"],
    };
    const tools = new Map(MCP_OPERATIONS.map((operation) => [operation.name, operation]));
    const { routes } = await (await api("")).json() as { routes: Array<{ method: string; path: string; operation?: string }> };
    for (const { method, path, operation } of routes) {
      const route = `${method} ${path}`;
      if (operation !== undefined && tools.has(operation)) continue;
      const [tool, action] = equivalents[route] ?? [];
      expect(tool, `${route} has no MCP equivalent`).toBeDefined();
      expect(tools.has(tool!), route).toBe(true);
      if (action === undefined) continue;
      const input = z.toJSONSchema(tools.get(tool!)!.input, { io: "input" }) as unknown as { properties: { action: { enum: string[] } } };
      expect(input.properties.action.enum, route).toContain(action);
    }
    // No stale entries either.
    expect(Object.keys(equivalents).filter((route) => !routes.some(({ method, path }) => `${method} ${path}` === route))).toEqual([]);
  });

  it("serves every operation at exactly one route, listed with its schemas", async () => {
    const response = await api("");
    expect(response.status).toBe(200);
    const { routes } = await response.json() as { routes: Array<{ method: string; path: string; operation?: string; input?: unknown }> };
    const served = routes.flatMap(({ operation }) => operation === undefined ? [] : [operation]);
    expect(served.sort()).toEqual(API_OPERATIONS.map(({ name }) => name).sort());
    expect(routes.find(({ operation }) => operation === "finance_get_cash_flow")).toMatchObject({
      method: "GET",
      path: "/api/v1/cash-flow",
      input: { type: "object", properties: { dateFrom: { type: "string" } } },
    });
  });

  it("answers as the tools do, before they leave out for a model what the answer repeats", async () => {
    onToday();
    await seed([
      { transactionDate: "2026-08-03", amount: "40.00", counterparty: "Esselunga" },
      { transactionDate: "2026-08-10", amount: "12.50", counterparty: "Esselunga" },
      { transactionDate: "2026-08-12", amount: "2500.00", direction: "credit", counterparty: "ACME SRL", description: "Stipendio" },
      { transactionDate: "2026-07-03", amount: "38.00", counterparty: "Esselunga" },
    ]);
    const range = { dateFrom: "2026-08-01", dateTo: "2026-08-30" };
    const cases: Array<[string, string, Record<string, unknown>]> = [
      ["finance_list_accounts", "/accounts", {}],
      ["finance_get_balances", "/balances", {}],
      ["finance_list_transactions", "/transactions", { ...range, limit: 2 }],
      ["finance_search_transactions", "/transactions/search", { ...range, query: "esselunga" }],
      ["finance_get_cash_flow", "/cash-flow", { ...range, groupBy: "week", compareTo: "previous_period" }],
      ["finance_get_spending_breakdown", "/spending", { ...range, groupBy: "payee", includeTransactions: true }],
      ["finance_list_recurring", "/recurring", { lookbackMonths: 3, includeStopped: true }],
      ["finance_review_activity", "/review", { ...range, baselineMonths: 1 }],
      ["finance_list_payee_categories", "/payees", { lookbackMonths: 2 }],
    ];
    for (const [tool, path, args] of cases) {
      const query = new URLSearchParams(Object.entries(args).map(([name, value]) => [name, String(value)]));
      const response = await api(`${path}${query.size === 0 ? "" : `?${query}`}`);
      expect(response.status, tool).toBe(200);
      const answer = await response.json() as Record<string, unknown>;
      const operation = MCP_OPERATIONS.find(({ name }) => name === tool)!;
      const asModelsRead = operation.mcpOutput === undefined ? answer : operation.mcpOutput.shape(answer as never, operation.input.parse(args) as never);
      expect(asModelsRead, tool).toEqual(await callTool(tool, args));
    }
  });

  it("pages with the same cursor as the tool", async () => {
    onToday();
    await seed(["01", "02", "03"].map((day) => ({ transactionDate: `2026-08-${day}`, counterparty: `Shop ${day}` })));
    const first = await (await api("/transactions?dateFrom=2026-08-01&dateTo=2026-08-30&limit=2")).json() as { nextCursor: string };
    const second = await api(`/transactions?dateFrom=2026-08-01&dateTo=2026-08-30&limit=2&cursor=${encodeURIComponent(first.nextCursor)}`);
    expect(await second.json()).toEqual(await callTool("finance_list_transactions", {
      dateFrom: "2026-08-01", dateTo: "2026-08-30", limit: 2, cursor: first.nextCursor,
    }));
  });

  it("answers 404 for a payee it does not know", async () => {
    onToday();
    await seed([{ transactionDate: "2026-08-03", counterparty: "Esselunga" }]);
    const response = await api("/payees/same", json("PUT", { payeeKey: "nessuno", sameAsKey: "esselunga" }));
    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({ error: "unknown_payee" });
  });

  it("names an account for every tool, keeps the name across a reconnect, and clears it", async () => {
    onToday();
    await seed([{ transactionDate: "2026-08-03", amount: "40.00", counterparty: "Esselunga" }]);
    const storageId = `api${seedRun}-${INTESA}`;
    const set = await api(`/accounts/${INTESA}/name`, json("PUT", { name: "  Conto casa " }));
    expect(set.status).toBe(200);
    expect(await set.json()).toEqual({ accountId: INTESA, name: "Conto casa" });

    const accounts = await callTool("finance_list_accounts", {}) as { accounts: Array<{ accountId: string; nickname?: string }> };
    expect(accounts.accounts).toEqual([expect.objectContaining({ accountId: INTESA, nickname: "Conto casa" })]);
    const breakdown = await callTool("finance_get_spending_breakdown", { dateFrom: "2026-08-01", dateTo: "2026-08-30", groupBy: "account" }) as
      { byCurrency: { EUR: { groups: Array<{ label: string }> } } };
    expect(breakdown.byCurrency.EUR.groups.map(({ label }) => label)).toEqual(["Intesa Sanpaolo Conto casa"]);

    // A renewed consent lists the same account under a new ID: the name follows it.
    const store = new TransactionStore(env.FINANCE_DB as unknown as D1Database, env.STORE_ENCRYPTION_KEY as string);
    const renewed = "22222222-2222-4222-8222-222222222222";
    const directory = (await store.directory())!;
    await store.saveDirectory({ ...directory, accounts: directory.accounts.map((entry) => ({ ...entry, account: { ...entry.account, accountId: renewed } })) });
    const after = await callTool("finance_list_accounts", {}) as { accounts: Array<{ accountId: string; nickname?: string }> };
    expect(after.accounts).toEqual([expect.objectContaining({ accountId: renewed, nickname: "Conto casa" })]);
    // Never saved into the account list the sync rewrites.
    expect((await store.directory())!.accounts[0]!.account).not.toHaveProperty("nickname");

    expect(await callTool("finance_setup", { action: "name_account", accountId: renewed, name: null })).toEqual({ result: "named", name: null });
    const cleared = await callTool("finance_list_accounts", {}) as { accounts: Array<Record<string, unknown>> };
    expect(cleared.accounts[0]).not.toHaveProperty("nickname");

    // An account whose bank was removed takes its name with its history.
    await callTool("finance_setup", { action: "name_account", accountId: renewed, name: "Conto casa" });
    await store.deleteHistoryExcept([]);
    const gone = await callTool("finance_list_accounts", {}) as { accounts: Array<Record<string, unknown>> };
    expect(gone.accounts[0]).not.toHaveProperty("nickname");
    expect(storageId).toBe(directory.accounts[0]!.storageId);
  });

  it("refuses to name an account it does not know, or with a name too long", async () => {
    onToday();
    await seed([{ transactionDate: "2026-08-03", counterparty: "Esselunga" }]);
    const unknown = await api("/accounts/33333333-3333-4333-8333-333333333333/name", json("PUT", { name: "Pro" }));
    expect(await unknown.json()).toMatchObject({ error: "unknown_account" });
    const long = await api(`/accounts/${INTESA}/name`, json("PUT", { name: "x".repeat(41) }));
    expect(long.status).toBe(400);
    expect(await long.json()).toMatchObject({ error: "invalid_request" });
  });

  it("answers 304 while the stored data and the day are the same, and reads again once either changes", async () => {
    onToday();
    await seed([{ transactionDate: "2026-08-03", counterparty: "Esselunga" }]);
    const path = "/transactions?dateFrom=2026-08-01&dateTo=2026-08-30";
    const first = await api(path);
    const etag = first.headers.get("ETag")!;
    // Data version, day, deployed code.
    expect(etag).toMatch(/^"[^.]+\.2026-08-30\.[^.]+"$/);
    expect(first.headers.get("Cache-Control")).toBe("private, no-cache");
    const same = await api(path, { headers: { "If-None-Match": etag } });
    expect(same.status).toBe(304);
    expect(same.headers.get("ETag")).toBe(etag);
    expect(same.headers.get("Cache-Control")).toBe("private, no-cache");
    expect(await same.text()).toBe("");
    // As Cloudflare sends it back after compressing the answer.
    expect((await api(path, { headers: { "If-None-Match": `W/${etag}` } })).status).toBe(304);

    // Any write changes it: here the owner's category.
    await api("/payees/category", json("PUT", { payeeKey: "Esselunga", category: "groceries" }));
    const changed = await api(path, { headers: { "If-None-Match": etag } });
    expect(changed.status).toBe(200);
    expect(changed.headers.get("ETag")).not.toBe(etag);
    expect(await changed.json()).toMatchObject({ transactions: [{ payeeCategory: { category: "groceries" } }] });

    // The next day: answers look back from today.
    const today = changed.headers.get("ETag")!;
    vi.setSystemTime(Date.parse("2026-08-31T09:00:00.000Z"));
    expect((await api(path, { headers: { "If-None-Match": today } })).status).toBe(200);
    // Live answers carry none, and nothing may keep them.
    const status = await api("/status");
    expect(status.headers.get("ETag")).toBeNull();
    expect(status.headers.get("Cache-Control")).toBe("no-store");
  });

  it("hands the app the whole analysed history, labelled as the tools label it", async () => {
    onToday();
    await seed([
      { transactionDate: "2026-08-03", counterparty: "Esselunga", amount: "12.50" },
      { transactionDate: "2026-02-10", counterparty: "Esselunga", amount: "9.00" },
      { transactionDate: "2026-08-04", counterparty: "Esselunga", amount: "3.00", status: "cancelled" },
    ]);
    const response = await api("/snapshot");
    expect(response.status).toBe(200);
    const etag = response.headers.get("ETag")!;
    expect(etag).toMatch(/^"[^.]+\.2026-08-30\.[^.]+"$/);
    // The app keeps it in its own copy and asks with the ETag itself: no second copy in its HTTP cache.
    expect(response.headers.get("Cache-Control")).toBe("private, no-store");
    const unchanged = await api("/snapshot", { headers: { "If-None-Match": etag } });
    expect(unchanged.status).toBe(304);
    expect(unchanged.headers.get("Cache-Control")).toBe("private, no-store");
    type Snapshot = { transactions: Array<{ id: string; amount: string; date?: string; kind?: string; leftOut?: string; payeeKey: string }>; knownFrom?: string; skipped: unknown };
    const snapshot = await response.json() as Snapshot;
    // Newest first; the cancelled record is listed but counts in no total, so it has no label.
    expect(snapshot.transactions.map(({ amount, date, kind, leftOut, payeeKey }) => [amount, date, kind ?? leftOut, payeeKey])).toEqual([
      ["3.00", "2026-08-04", "notMoney", "esselunga"],
      ["12.50", "2026-08-03", "spending", "esselunga"],
      ["9.00", "2026-02-10", "spending", "esselunga"],
    ]);
    expect(snapshot).toMatchObject({ knownFrom: "2026-01-01", skipped: { missingDate: 0, unknownStatus: 0 } });
    // The same spending the tools count.
    expect(await callTool("finance_get_cash_flow", { dateFrom: "2026-01-01", dateTo: TODAY, groupBy: "none" }))
      .toMatchObject({ totalsByCurrency: { EUR: { spending: "21.50" } } });
    // Ids: one per transaction, the same in the next snapshot.
    const ids = snapshot.transactions.map(({ id }) => id);
    expect(new Set(ids).size).toBe(3);
    const again = await (await api("/snapshot")).json() as Snapshot;
    expect(again.transactions.map(({ id }) => id)).toEqual(ids);
    // Not a tool: a model has no use for the whole history in one answer.
    expect(MCP_OPERATIONS.some(({ name }) => name === "finance_get_snapshot")).toBe(false);
  });

  it("hands the app both payee lists from one read, as the list gives each", async () => {
    onToday();
    await seed([
      { transactionDate: "2026-08-03", counterparty: "Esselunga", amount: "12.50" },
      { transactionDate: "2026-08-27", counterparty: "Acme Payroll", amount: "2000.00", direction: "credit" },
    ]);
    const response = await api("/payees/lists");
    expect(response.status).toBe(200);
    expect(response.headers.get("ETag")).not.toBeNull();
    const lists = await response.json() as { out: unknown; in: { payees: Array<{ payeeKey: string }> } };
    const list = async (direction: string) => {
      const { dataAsOf: _, ...rest } = await (await api(`/payees?direction=${direction}&limit=1000`)).json() as Record<string, unknown>;
      return rest;
    };
    expect(lists.out).toEqual(await list("out"));
    expect(lists.in).toEqual(await list("in"));
    expect(lists.in.payees.map(({ payeeKey }) => payeeKey)).toEqual(["acme payroll"]);
    expect(MCP_OPERATIONS.some(({ name }) => name === "finance_get_payee_lists")).toBe(false);
  });

  it("applies the owner's income category on a name to the payee it is merged into, in every answer", async () => {
    onToday();
    await seed([
      { transactionDate: "2026-08-03", counterparty: "Sam", amount: "40.00", direction: "credit" },
      { transactionDate: "2026-08-10", counterparty: "Sam O", amount: "30.00", direction: "credit" },
    ]);
    expect((await api("/payees/category", json("PUT", { payeeKey: "sam", direction: "in", category: "family" }))).status).toBe(200);
    expect((await api("/payees/same", json("PUT", { payeeKey: "sam", sameAsKey: "sam o" }))).status).toBe(200);
    const list = await (await api("/payees?direction=in")).json() as { payees: Array<Record<string, unknown>> };
    expect(list.payees.find(({ payeeKey }) => payeeKey === "sam o")).toMatchObject({ category: "family", source: "you" });
    const found = await callTool("finance_search_transactions", { dateFrom: "2026-01-01", dateTo: TODAY, payeeKey: "sam o" }) as { transactions: Array<{ category: string }> };
    expect(found.transactions.map(({ category }) => category)).toEqual(["family", "family"]);
  });

  it("lists a payee in the list the owner's transfers in the other one decides, until the owner sets this one too", async () => {
    onToday();
    await seed([
      { transactionDate: "2026-08-03", counterparty: "Pot Savings", amount: "100.00" },
      { transactionDate: "2026-08-20", counterparty: "Pot Savings", amount: "40.00", direction: "credit" },
    ]);
    type List = { payees: Array<Record<string, unknown>> };
    const spending = async () => ((await (await api("/payees?direction=out")).json()) as List).payees.find(({ payeeKey }) => payeeKey === "pot savings");
    await api("/payees/category", json("PUT", { payeeKey: "pot savings", direction: "in", category: "transfers" }));
    // Its money out counts as transfers too, and the list says so, and where it was set.
    expect(await spending()).toMatchObject({ category: "transfers", source: "you", fromList: "in" });
    // The owner's own spending category takes this direction back.
    await api("/payees/category", json("PUT", { payeeKey: "pot savings", direction: "out", category: "people" }));
    expect(await spending()).toMatchObject({ category: "people", source: "you" });
    expect(await spending()).not.toHaveProperty("fromList");
  });

  it("lists a payee whose money in the bank calls cashback as money back, as its transactions are labelled", async () => {
    onToday();
    await seed([
      { transactionDate: "2026-08-05", counterparty: "Revolut", description: "Pro Cashback from plan", amount: "0.95", direction: "credit" },
      { transactionDate: "2026-08-27", counterparty: "Acme Payroll", amount: "2000.00", direction: "credit" },
      // Only partly cashback: undecided, as its other money has no category yet.
      { transactionDate: "2026-08-06", counterparty: "Neobank", description: "Cashback on card spending", amount: "1.00", direction: "credit" },
      { transactionDate: "2026-08-07", counterparty: "Neobank", description: "Interest", amount: "3.00", direction: "credit" },
    ]);
    const list = await (await api("/payees?direction=in")).json() as { payees: Array<Record<string, unknown>>; totals: Record<string, number> };
    expect(list.payees.find(({ payeeKey }) => payeeKey === "revolut")).toMatchObject({ category: "money_back", source: "kind" });
    expect(list.totals).toMatchObject({ payees: 3, byWording: 1, undecided: 2 });
    expect(list.payees.find(({ payeeKey }) => payeeKey === "neobank")).toMatchObject({ category: "uncategorised" });
    expect(list.payees.find(({ payeeKey }) => payeeKey === "neobank")).not.toHaveProperty("source");
    // The list and search agree on what is money back.
    const moneyBack = await (await api("/payees?direction=in&category=money_back")).json() as { payees: Array<{ payeeKey: string }> };
    expect(moneyBack.payees.map(({ payeeKey }) => payeeKey)).toEqual(["revolut"]);
    expect(await callTool("finance_search_transactions", { dateFrom: "2026-01-01", dateTo: TODAY, category: "money_back", categoryList: "in" }))
      .toMatchObject({ transactions: expect.arrayContaining([expect.objectContaining({ payeeKey: "revolut", kind: "refund" })]) });
  });

  it("sets a payee's category from a JSON body only", async () => {
    onToday();
    await seed([{ transactionDate: "2026-08-03", counterparty: "Esselunga" }]);
    const form = await api("/payees/category", {
      method: "PUT",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: "payeeKey=esselunga&category=groceries",
    });
    expect(form.status).toBe(400);
    expect(await form.json()).toMatchObject({ error: "invalid_request" });

    const set = await api("/payees/category", json("PUT", { payeeKey: "Esselunga", category: "groceries" }));
    expect(set.status).toBe(200);
    expect(await set.json()).toEqual({ payeeKey: "esselunga", direction: "out", category: "groceries", source: "you" });
    const payees = await (await api("/payees?lookbackMonths=1")).json() as { payees: Array<Record<string, unknown>> };
    expect(payees.payees).toContainEqual(expect.objectContaining({ payeeKey: "esselunga", category: "groceries", source: "you" }));
  });
});

describe("the whole stored history", () => {
  it("lists payees paid over a year ago, and reads ranges longer than a year", async () => {
    onToday();
    await seed([
      { transactionDate: "2025-03-03", counterparty: "Old Bakery" },
      { transactionDate: "2026-08-03", counterparty: "Esselunga" },
    ]);
    const keys = async (query: string) =>
      ((await (await api(`/payees${query}`)).json()) as { payees: Array<{ payeeKey: string }> }).payees.map(({ payeeKey }) => payeeKey);
    expect(await keys("")).toEqual(expect.arrayContaining(["old bakery", "esselunga"]));
    expect(await keys("?lookbackMonths=12")).not.toContain("old bakery");
    const lists = await (await api("/payees/lists")).json() as { out: { payees: Array<{ payeeKey: string }> } };
    expect(lists.out.payees.map(({ payeeKey }) => payeeKey)).toContain("old bakery");
    const twoYears = await api(`/cash-flow?dateFrom=2025-01-01&dateTo=${TODAY}`);
    expect(twoYears.status).toBe(200);
  });
});

describe("the owner's notes", () => {
  type Listed = { transactions: Array<{ id: string; payee: string; note?: string }> };
  const august = { dateFrom: "2026-08-01", dateTo: "2026-08-30" };

  it("saves a note on a transaction for every tool, finds it by its words and clears it", async () => {
    onToday();
    await seed([
      { transactionDate: "2026-08-03", amount: "84.00", counterparty: "Trattoria Da Mario", reference: "T1" },
      { transactionDate: "2026-08-04", amount: "40.00", counterparty: "Esselunga", reference: "E1" },
    ]);
    const listed = await callTool("finance_list_transactions", august) as Listed;
    const dinner = listed.transactions.find(({ payee }) => payee === "Trattoria Da Mario")!;
    expect(dinner.id).toMatch(/^[\w-]{16}$/);
    expect(dinner).not.toHaveProperty("note");

    // One line of plain text, whatever the client sends.
    expect(await callTool("finance_set_transaction_note", { id: dinner.id, note: " Weekend trip:\nSam owes 42 " }))
      .toEqual({ id: dinner.id, note: "Weekend trip: Sam owes 42" });

    const again = await callTool("finance_list_transactions", august) as Listed;
    expect(again.transactions.map(({ payee, note }) => [payee, note])).toEqual([["Esselunga", undefined], ["Trattoria Da Mario", "Weekend trip: Sam owes 42"]]);
    const found = await callTool("finance_search_transactions", { ...august, query: "weekend" }) as Listed;
    expect(found.transactions.map(({ id }) => id)).toEqual([dinner.id]);
    const breakdown = await callTool("finance_get_spending_breakdown", { ...august, groupBy: "payee", includeTransactions: true }) as
      { byCurrency: { EUR: { groups: Array<{ key: string; transactions?: Array<{ note?: string }> }> } } };
    const trattoria = breakdown.byCurrency.EUR.groups.find(({ key }) => key.includes("trattoria"))!;
    expect(trattoria.transactions?.[0]?.note).toBe("Weekend trip: Sam owes 42");
    const snapshot = await (await api("/snapshot")).json() as Listed;
    expect(snapshot.transactions.find(({ id }) => id === dinner.id)?.note).toBe("Weekend trip: Sam owes 42");

    const notes = await callTool("finance_list_notes", {}) as { notes: Array<Record<string, unknown>> };
    expect(notes.notes).toEqual([{
      id: dinner.id, note: "Weekend trip: Sam owes 42", setAt: expect.any(String),
      transaction: { accountId: INTESA, date: "2026-08-03", amount: "84.00", currency: "EUR", direction: "debit", status: "booked", payee: "Trattoria Da Mario" },
    }]);

    expect(await callTool("finance_set_transaction_note", { id: dinner.id, note: null })).toEqual({ id: dinner.id, note: null });
    expect((await callTool("finance_list_notes", {}) as { notes: unknown[] }).notes).toEqual([]);
    const cleared = await callTool("finance_list_transactions", august) as Listed;
    expect(cleared.transactions.every((transaction) => !("note" in transaction))).toBe(true);
  });

  it("sets a note through the API, which a new snapshot then carries", async () => {
    onToday();
    await seed([{ transactionDate: "2026-08-03", amount: "84.00", counterparty: "Trattoria Da Mario" }]);
    const before = await api("/snapshot");
    const { transactions: [only] } = await before.json() as Listed;
    const set = await api(`/transactions/${only!.id}/note`, json("PUT", { note: "Team dinner" }));
    expect(set.status).toBe(200);
    expect(await set.json()).toEqual({ id: only!.id, note: "Team dinner" });
    // A note changes the stored data, so the app's kept copy is read again.
    const after = await api("/snapshot", { headers: { "If-None-Match": before.headers.get("ETag")! } });
    expect(after.status).toBe(200);
    expect((await api("/notes").then((response) => response.json()) as { notes: Array<{ note: string }> }).notes.map(({ note }) => note)).toEqual(["Team dinner"]);
  });

  it("lists a note whose transaction is gone, newest first, by an id that clears it", async () => {
    onToday();
    const shop = { transactionDate: "2026-08-04", amount: "40.00", counterparty: "Esselunga", reference: "E1" };
    await seed([{ transactionDate: "2026-08-03", amount: "84.00", counterparty: "Trattoria Da Mario", status: "pending" }, shop]);
    const { transactions } = await callTool("finance_list_transactions", august) as Listed;
    const [hold, bought] = ["Trattoria Da Mario", "Esselunga"].map((name) => transactions.find(({ payee }) => payee === name)!);
    await callTool("finance_set_transaction_note", { id: hold!.id, note: "Team dinner" });
    vi.setSystemTime(new Date(`${TODAY}T12:01:00.000Z`));
    await callTool("finance_set_transaction_note", { id: bought!.id, note: "Groceries for the party" });
    // The hold drops at the next sync and nothing replaces it.
    const store = new TransactionStore(env.FINANCE_DB as unknown as D1Database, env.STORE_ENCRYPTION_KEY as string);
    const shopRow: Transaction = { accountId: INTESA, currency: "EUR", direction: "debit", status: "booked", ...shop };
    await store.save(`api${seedRun}-${INTESA}`, { dateFrom: "2026-01-01", dateTo: TODAY }, [shopRow], { complete: true, now: SYNCED_AT + 1 });

    const listed = await callTool("finance_list_notes", {}) as { notes: Array<Record<string, unknown>> };
    expect(listed.notes).toMatchObject([
      { id: bought!.id, note: "Groceries for the party" },
      { id: hold!.id, note: "Team dinner", unattached: true, transaction: { accountId: INTESA, date: "2026-08-03", status: "pending", payee: "Trattoria Da Mario" } },
    ]);
    expect(listed.notes[0]).not.toHaveProperty("unattached");
    expect(await callTool("finance_set_transaction_note", { id: hold!.id, note: null })).toEqual({ id: hold!.id, note: null });
    expect((await callTool("finance_list_notes", {}) as { notes: Array<{ id: string }> }).notes.map(({ id }) => id)).toEqual([bought!.id]);
  });

  it("keeps a note to one line of plain text, and clears it when nothing is left", async () => {
    onToday();
    await seed([{ transactionDate: "2026-08-03", amount: "84.00", counterparty: "Trattoria Da Mario" }]);
    const { transactions: [only] } = await callTool("finance_list_transactions", august) as Listed;
    const set = async (note: string) => (await callTool("finance_set_transaction_note", { id: only!.id, note }) as { note: string | null }).note;
    expect(await set("a\u202Eb\u0007c")).toBe("a b c");
    expect(await set("\u{1F468}\u200D\u{1F469}\u200D\u{1F467} dinner")).toBe("\u{1F468}\u200D\u{1F469}\u200D\u{1F467} dinner");
    expect(await set("x".repeat(280))).toBe("x".repeat(280));
    expect(await set(" \n\t ")).toBeNull();
    expect((await callTool("finance_list_notes", {}) as { notes: unknown[] }).notes).toEqual([]);
  });

  it("refuses an unknown id, and a note too long", async () => {
    onToday();
    await seed([{ transactionDate: "2026-08-03", counterparty: "Esselunga" }]);
    const unknown = await api(`/transactions/${"A".repeat(16)}/note`, json("PUT", { note: "x" }));
    expect(unknown.status).toBe(404);
    expect(await unknown.json()).toMatchObject({ error: "unknown_transaction" });
    const tool = await toolResult("finance_set_transaction_note", { id: "A".repeat(16), note: "x" });
    expect(tool.isError).toBe(true);
    expect(tool.content[0]?.text).toContain("finance_search_transactions");
    const { transactions: [only] } = await callTool("finance_list_transactions", august) as Listed;
    const long = await api(`/transactions/${only!.id}/note`, json("PUT", { note: "x".repeat(281) }));
    expect(long.status).toBe(400);
    // Fewer characters than an id could match more than one transaction: never guessed at.
    expect((await api(`/transactions/${only!.id.slice(0, 8)}/note`, json("PUT", { note: "x" }))).status).toBe(400);
  });
});

describe("API input and errors", () => {
  it("refuses unknown, repeated and invalid parameters with the reasons", async () => {
    onToday();
    const unknown = await api("/cash-flow?dateFrom=2026-08-01&dateTo=2026-08-30&groupby=week");
    expect(unknown.status).toBe(400);
    expect(await unknown.json()).toMatchObject({ error: "invalid_request", message: "Unknown parameter: groupby." });

    const repeated = await api("/cash-flow?dateFrom=2026-08-01&dateFrom=2026-08-02&dateTo=2026-08-30");
    expect(repeated.status).toBe(400);

    const future = await api("/cash-flow?dateFrom=2026-09-01&dateTo=2026-09-30");
    expect(future.status).toBe(400);
    expect(await future.json()).toMatchObject({
      error: "invalid_request",
      issues: [{ path: "dateFrom", message: `dateFrom must not be in the future; today is ${TODAY} (UTC)` }],
    });

    const notANumber = await api("/recurring?lookbackMonths=many");
    expect(notANumber.status).toBe(400);
  });

  it("returns a tool's own error code", async () => {
    onToday();
    const response = await api("/transactions/search?dateFrom=2026-08-01&dateTo=2026-08-30");
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: "invalid_search" });
  });

  it("refuses other sites, unknown routes and wrong methods", async () => {
    const crossSite = await api("/accounts", { headers: { Origin: "https://evil.test" } });
    expect(crossSite.status).toBe(403);
    expect(await crossSite.json()).toMatchObject({ error: "origin_not_allowed" });
    // Above all the routes that change something; DELETE reads no body, so only Origin guards it.
    for (const [path, method] of [
      ["/connections/22222222-2222-4222-8222-222222222222", "DELETE"],
      ["/connections/link", "POST"], ["/sync/link", "POST"], ["/sync", "POST"], ["/payees/category", "PUT"],
    ] as const) {
      const refused = await api(path, { method, headers: { Origin: "https://evil.test", "Content-Type": "application/json" }, body: "{}" });
      expect(refused.status, `${method} ${path}`).toBe(403);
    }

    expect((await api("/nothing")).status).toBe(404);
    const wrongMethod = await api("/accounts", { method: "POST" });
    expect(wrongMethod.status).toBe(405);
    expect(wrongMethod.headers.get("Allow")).toBe("GET");
    expect(wrongMethod.headers.get("Cache-Control")).toBe("no-store");
  });

  it("serves no bank data when the stored history cannot be used, but still says why", async () => {
    const { STORE_ENCRYPTION_KEY: _key, ...withoutKey } = env as WorkerEnv;
    const accounts = await api("/accounts", {}, withoutKey as WorkerEnv);
    expect(accounts.status).toBe(503);
    expect(await accounts.json()).toMatchObject({ error: "store_unavailable", failure: "key_missing" });
    const status = await api("/status", {}, withoutKey as WorkerEnv);
    expect(status.status).toBe(200);
    expect(await status.json()).toMatchObject({ store: { available: false, failure: "key_missing" } });

    // The same over MCP: data tools refuse, the status tool explains.
    const listed = await toolResult("finance_list_accounts", {}, withoutKey as WorkerEnv);
    expect(listed.isError).toBe(true);
    expect(listed.content[0]!.text).toContain("unavailable (key_missing)");
    expect(await toolResult("finance_get_status", {}, withoutKey as WorkerEnv))
      .toMatchObject({ structuredContent: { store: { available: false, failure: "key_missing" } } });
    // Sync now cannot start, and says why with the store's own error.
    for (const path of ["/sync/link", "/sync"]) {
      const sync = await api(path, json("POST", {}), withoutKey as WorkerEnv);
      expect(sync.status, path).toBe(503);
      expect(await sync.json()).toMatchObject({ error: "store_unavailable", failure: "key_missing" });
    }
    // Connecting a bank still works: it is how a store problem gets fixed afterwards.
    expect((await api("/connections/link", json("POST", { country: "IT", bank: "x" }), withoutKey as WorkerEnv)).status)
      .not.toBe(503);
  });
});

describe("setup through the API", () => {
  it("reports the store, the providers and alerts", async () => {
    onToday();
    await seed([{ transactionDate: "2026-08-03" }]);
    const response = await api("/status");
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      store: { available: true, coveredFrom: expect.any(String), staleAccounts: [] },
      providers: expect.arrayContaining([{ label: "EU banks (Enable Banking)", configured: true }]),
      alerts: { configured: expect.any(Boolean) },
    });
  });

  it("names the accounts behind, by the alert's rule, instead of sync counts to add up", async () => {
    onToday();
    await seed([{ transactionDate: "2026-08-03" }]);
    // A day and a half after the sync, the account is behind.
    vi.setSystemTime(SYNCED_AT + 36 * 3_600_000);
    const { store } = await (await api("/status")).json() as { store: Record<string, unknown> };
    expect(store.staleAccounts).toEqual([{ accountId: INTESA, institution: "Intesa Sanpaolo", lastSyncedAt: new Date(SYNCED_AT).toISOString() }]);
    expect(store.lastSync ?? {}).not.toHaveProperty("accountsSynced");
  });

  it("lists connections and refuses to remove one that does not exist", async () => {
    expect(await (await api("/connections")).json()).toEqual({ connections: [], errors: [] });
    const missing = await api("/connections/22222222-2222-4222-8222-222222222222", { method: "DELETE" });
    expect(missing.status).toBe(404);
    expect(await missing.json()).toMatchObject({ error: "unknown_session" });
    expect((await api("/connections/not-a-session", { method: "DELETE" })).status).toBe(404);
  });

  it("checks the bank list's filter before asking the provider", async () => {
    const response = await api("/banks?country=ITA");
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: "invalid_request", issues: [{ path: "country" }] });
  });

  it("starts Sync now and reports how it went", async () => {
    await using workflows = await introspectWorkflow(env.SYNC_WORKFLOW);
    const started = await api("/sync", json("POST", {}));
    expect(started.status).toBe(202);
    const { id } = await started.json() as { id: string };
    expect(id).toMatch(/^manual-\d{13}-[0-9a-f]{8}$/);
    const [instance] = await workflows.get();
    await instance!.waitForStatus("complete");
    expect(await (await api(`/sync/${id}`)).json()).toEqual({ id, state: "complete" });
    expect((await api("/sync/not-a-sync")).status).toBe(404);
    // Only JSON starts a sync, so a form on another site cannot.
    expect((await api("/sync", { method: "POST" })).status).toBe(400);
  });
});

describe("one-time links from the tools and the API", () => {
  const UK = {
    TRUELAYER_CLIENT_ID: "personalfinance-abc123",
    TRUELAYER_CLIENT_SECRET: "test-client-secret",
    TOKEN_ENCRYPTION_KEY: btoa(String.fromCharCode(...new Uint8Array(32).fill(5))),
  };
  const withTrueLayer = { ...env, ...UK } as WorkerEnv;

  it("connects a bank from a link and lands on the slim page, not /setup", async () => {
    const created = await api("/connections/link", json("POST", { country: "GB" }), withTrueLayer);
    expect(created.status).toBe(200);
    const { link } = await created.json() as { link: string };
    expect(link).toMatch(/^https:\/\/finance\.test\/link\/[A-Za-z0-9_-]{43}$/);

    // Opening it goes straight to the bank, with a state the callback will accept.
    const opened = await fetchWorker(new Request(link), withTrueLayer);
    expect(opened.status).toBe(303);
    const bank = new URL(opened.headers.get("Location")!);
    expect(bank.origin).toBe("https://auth.truelayer.com");
    expect(bank.searchParams.get("redirect_uri")).toBe("https://finance.test/callback/truelayer");
    expect((await fetchWorker(new Request(link), withTrueLayer)).status).toBe(410);

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) =>
      new URL(String(input)).pathname === "/connect/token"
        ? Response.json({ access_token: "access", expires_in: 3600, refresh_token: "refresh" })
        : Response.json({ results: [{ provider: { provider_id: "ob-monzo", display_name: "Monzo" } }] }));
    const callback = await fetchWorker(new Request(
      `https://finance.test/callback/truelayer?code=abc&state=${bank.searchParams.get("state")}`,
    ), withTrueLayer);
    expect(callback.status).toBe(303);
    expect(callback.headers.get("Location")).toBe("/done?connected=1");
    vi.restoreAllMocks();

    const done = await (await fetchWorker(new Request("https://finance.test/done?connected=1"), withTrueLayer)).text();
    expect(done).toContain("Bank connected.");
    expect(done).toContain('<input type="hidden" name="from" value="link">');
    expect(done).not.toContain("Stored history");

    const connections = await (await api("/connections", {}, withTrueLayer)).json() as { connections: Array<Record<string, unknown>> };
    expect(connections.connections).toContainEqual(expect.objectContaining({ institution: "Monzo", country: "GB", state: "active" }));
  });

  it("starts Sync now from a link the MCP tool hands out, with the browser's presence", async () => {
    await using workflows = await introspectWorkflow(env.SYNC_WORKFLOW);
    const { link } = await callTool("finance_setup", { action: "sync" }) as { link: string };
    const opened = await fetchWorker(new Request(link, { headers: { "CF-Connecting-IP": "203.0.113.7", "User-Agent": "Phone" } }));
    expect(opened.status).toBe(303);
    const location = opened.headers.get("Location")!;
    expect(location).toMatch(/^\/done\?sync=manual-\d{13}-[0-9a-f]{8}$/);
    const [instance] = await workflows.get();
    await instance!.waitForStatus("complete");
    const page = await (await fetchWorker(new Request(`https://finance.test${location}`))).text();
    expect(page).toContain("Sync done.");
    expect(page).not.toContain("Stored history");
    expect((await fetchWorker(new Request(link))).status).toBe(410);
  });

  it("renews a connection from a link: logging in to the same bank replaces the old one", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) =>
      new URL(String(input)).pathname === "/connect/token"
        ? Response.json({ access_token: "access", expires_in: 3600, refresh_token: "refresh" })
        : Response.json({ results: [{ provider: { provider_id: "ob-monzo", display_name: "Monzo" } }] }));
    /** Opens a link and finishes the bank login at the callback; where the browser lands. */
    const loginThrough = async (link: string) => {
      const bank = new URL((await fetchWorker(new Request(link), withTrueLayer)).headers.get("Location")!);
      const callback = await fetchWorker(new Request(
        `https://finance.test/callback/truelayer?code=abc&state=${bank.searchParams.get("state")}`,
      ), withTrueLayer);
      return callback.headers.get("Location");
    };
    const connectionIds = async () => ((await (await api("/connections", {}, withTrueLayer)).json()) as {
      connections: Array<{ institution?: string; connectionId: string }>;
    }).connections.map(({ connectionId }) => connectionId);

    // Connections an earlier test left behind stay out of the count.
    const before = await connectionIds();
    const first = await (await api("/connections/link", json("POST", { country: "GB" }), withTrueLayer)).json() as { link: string };
    expect(await loginThrough(first.link)).toBe("/done?connected=1");
    const old = (await connectionIds()).find((id) => !before.includes(id))!;

    const unknown = await api("/connections/77777777-7777-4777-8777-777777777777/link", json("POST", {}), withTrueLayer);
    expect(unknown.status).toBe(404);
    expect(await unknown.json()).toMatchObject({ error: "unknown_session" });

    const renew = await (await api(`/connections/${old}/link`, json("POST", {}), withTrueLayer)).json() as { link: string };
    expect(await loginThrough(renew.link)).toBe("/done?renewed=1");
    const after = (await connectionIds()).filter((id) => !before.includes(id));
    expect(after).toHaveLength(1);
    expect(after).not.toContain(old);
    vi.restoreAllMocks();

    const done = await (await fetchWorker(new Request("https://finance.test/done?renewed=1"), withTrueLayer)).text();
    expect(done).toContain("Bank reconnected. The previous connection was removed.");
  });

  it("says a link cannot continue while the provider secrets are invalid, as the tools do", async () => {
    const { link } = await (await api("/connections/link", json("POST", { country: "GB" }), withTrueLayer)).json() as { link: string };
    const broken = { ...withTrueLayer, TOKEN_ENCRYPTION_KEY: "not base64!" } as WorkerEnv;
    const opened = await fetchWorker(new Request(link), broken);
    expect(opened.status).toBe(503);
    expect(await opened.text()).toContain("Check the Worker secrets.");
  });

  it("answers wrong methods, unknown links and bare /done on the link pages", async () => {
    expect((await fetchWorker(new Request("https://finance.test/link/abc", { method: "POST" }))).status).toBe(405);
    const unknown = await fetchWorker(new Request(`https://finance.test/link/${"A".repeat(43)}`));
    expect(unknown.status).toBe(410);
    expect(await unknown.text()).toContain("Ask for a new one.");
    expect(await (await fetchWorker(new Request("https://finance.test/done"))).text()).toContain("Nothing to show.");
  });

  it("makes setup one tool over MCP: each action checks its fields, and connect picks the bank by name", async () => {
    const missing = await toolResult("finance_setup", { action: "renew" });
    expect(missing.isError).toBe(true);
    expect(missing.content[0]!.text).toContain("renew needs connectionId");
    expect((await toolResult("finance_setup", { action: "connect" })).content[0]!.text).toContain("connect needs country");
    expect((await toolResult("finance_setup", { action: "name_account", accountId: "33333333-3333-4333-8333-333333333333" })).content[0]!.text).toContain("name_account needs name");
    // No provider to name: the Worker picks it, and one an older client still sends is ignored.
    const named = await toolResult("finance_setup", { action: "renew", connectionId: "77777777-7777-4777-8777-777777777777", provider: "truelayer" });
    expect(named.content[0]!.text).toContain("No such connection");

    // Asking Enable Banking for its banks needs a key that signs.
    const { privateKey } = await generateKeyPair("RS256", { extractable: true });
    const withKey = { ...env, ENABLE_BANKING_PRIVATE_KEY_PEM: await exportPKCS8(privateKey) } as WorkerEnv;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      expect(new URL(String(input)).pathname).toBe("/aspsps");
      return Response.json({
        aspsps: ["Intesa Sanpaolo", "Intesa Sanpaolo Private Banking", "Fineco"].map((name) => ({ name, country: "IT", maximum_consent_validity: 15_552_000 })),
      });
    });
    const connect = { action: "connect", country: "it" };
    // A name that fits several banks lists them; an exact or only fit makes the link.
    expect(await callTool("finance_setup", { ...connect, bank: "sanpaolo" }, withKey))
      .toEqual({ result: "choose_bank", banks: ["Intesa Sanpaolo", "Intesa Sanpaolo Private Banking"], total: 2 });
    expect(await callTool("finance_setup", { ...connect, bank: "nothing like it" }, withKey)).toEqual({ result: "choose_bank", banks: [], total: 0 });
    for (const bank of ["intesa sanpaolo", "fineco"]) {
      expect(await callTool("finance_setup", { ...connect, bank }, withKey)).toMatchObject({ result: "link", link: expect.stringMatching(/^https:\/\/finance\.test\/link\//) });
    }
  });

  it("removes a connection through the API only for a known one", async () => {
    const response = await api("/connections/22222222-2222-4222-8222-222222222222", { method: "DELETE" }, withTrueLayer);
    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({ error: "unknown_session" });
  });
});
