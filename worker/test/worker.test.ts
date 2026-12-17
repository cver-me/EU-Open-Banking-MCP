import { createExecutionContext, env } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import packageJson from "../package.json";
import worker from "../src/index";
import { CATEGORY_VERSION } from "../src/analysis/categories";
import { shiftMonths } from "../src/analysis/periods";
import { APPS } from "../src/mcp/apps";
import { type Breakdown, searchArguments } from "../src/mcp/apps/spending-contract";
import { MAX_INSTRUCTIONS_LENGTH } from "../src/mcp/server";
import { MCP_OPERATIONS } from "../src/operations";
import {
  callTool, DESCRIPTION_LIMIT, fetchAuthenticated, mcpRequest, onToday, openStore, seed, seededStorageId, SYNCED_AT, TODAY,
  TOOL_LIST_BUDGET, toolSize, type WorkerEnv,
} from "./support/worker";

// The Worker end to end: Access, the MCP protocol, and every tool answering from the store.
// Tests seed the store the way a sync would leave it; the sync has its own tests.

const INTESA = "11111111-1111-4111-8111-111111111111";
const REVOLUT = "44444444-4444-4444-8444-444444444444";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});


describe("Worker boundary", () => {
  it("serves the setup page only after Access authentication", async () => {
    const response = await fetchAuthenticated(new Request("https://localhost/setup"));
    expect(response.status).toBe(200);
    expect(await response.text()).toContain("Connect a bank");
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(response.headers.get("Content-Security-Policy")).toContain("form-action 'self'");
    expect(response.headers.get("X-Content-Type-Options")).toBe("nosniff");
  });

  it("does not expose arbitrary routes", async () => {
    expect((await fetchAuthenticated(new Request("https://localhost/not-a-route"))).status).toBe(404);
  });

  it.each([{}, { "Cf-Access-Jwt-Assertion": "caller-controlled" }])(
    "fails closed without the platform's Access context, whatever the request says",
    async (headers) => {
      const response = await worker.fetch(new Request("https://mcp.example.com/setup", { headers }), env as Env, createExecutionContext());
      expect(response.status).toBe(403);
      expect(await response.json()).toEqual({ error: "access_required" });
    },
  );

  it("publishes the narrow finance tools, read-only except categories, notes, account names and bank connections", async () => {
    const response = await fetchAuthenticated(mcpRequest(1, "tools/list", {}));
    expect(response.status).toBe(200);
    expect(response.headers.get("Mcp-Session-Id")).toBeNull();
    const { result } = (await response.json()) as {
      result: {
        resultType: string;
        ttlMs: number;
        cacheScope: string;
        _meta: Record<string, unknown>;
        tools: Array<{
          name: string;
          title?: string;
          description?: string;
          inputSchema?: { type?: string; additionalProperties?: boolean; required?: string[]; properties?: Record<string, { enum?: string[]; format?: string }> };
          outputSchema?: { properties?: Record<string, { description?: string; items?: { properties?: Record<string, { enum?: string[]; description?: string }> } }> };
          annotations?: Record<string, boolean>;
          _meta?: { ui?: { resourceUri?: string; entrypoints?: Array<{ type: string }> }; "openai/ui"?: { entrypoints?: Array<{ type: string }> } };
        }>;
      };
    };
    expect(result).toMatchObject({
      resultType: "complete",
      ttlMs: 300_000,
      cacheScope: "private",
      _meta: { "io.modelcontextprotocol/serverInfo": { name: "personal-finance-eu-mcp", version: packageJson.version } },
    });
    expect(result.tools.map((tool) => tool.name)).toEqual([
      "finance_list_accounts",
      "finance_get_balances",
      "finance_list_transactions",
      "finance_search_transactions",
      "finance_set_transaction_note",
      "finance_list_notes",
      "finance_get_cash_flow",
      "finance_get_spending_breakdown",
      "finance_list_recurring",
      "finance_review_activity",
      "finance_list_payee_categories",
      "finance_set_payee_category",
      "finance_set_same_payee",
      "finance_get_status",
      "finance_show_spending",
      "finance_setup",
    ]);
    const writes = ["finance_set_transaction_note", "finance_set_payee_category", "finance_set_same_payee", "finance_setup"];
    // Each call of finance_setup can make a new one-time link.
    const creates = ["finance_setup"];
    for (const tool of result.tools) {
      // finance_setup can remove a connection: the one destructive tool, and the one that acts at a provider.
      const destructive = tool.name === "finance_setup";
      expect(tool.annotations).toMatchObject({
        readOnlyHint: !destructive && !writes.includes(tool.name),
        destructiveHint: destructive,
        idempotentHint: !creates.includes(tool.name),
        openWorldHint: destructive,
      });
      expect(tool.description!.length).toBeLessThan(DESCRIPTION_LIMIT);
      // The Worker picks the provider; no tool asks for one or names one.
      expect(`${tool.description} ${JSON.stringify(tool.inputSchema)}`).not.toMatch(/truelayer|enable.banking|\bprovider\b/i);
      // Behavioural guidance lives in the server instructions, not in tool descriptions.
      expect(tool.description).not.toMatch(/\b(?:tell the owner|do not retry|never add them)\b/i);
      // Nothing about bank pages or providers is left in what the tools return.
      expect(Object.keys(tool.outputSchema?.properties ?? {})).not.toContain("pagesScanned");
      expect(Object.keys(tool.outputSchema?.properties ?? {})).not.toContain("providerErrors");
    }
    // What the model reads of the tool list: names, titles, descriptions and input schemas
    // (clients do not pass output schemas on). Raise the budget only knowingly: a rare action
    // belongs in finance_setup rather than a tool of its own (docs/api-to-mcp.md, "App and MCP").
    const read = result.tools.reduce((sum, tool) => sum + toolSize(tool), 0);
    expect(read).toBeLessThanOrEqual(TOOL_LIST_BUDGET);
    // Without what no model needs: the $schema URL, and zod's pattern beside format "date".
    const listed = JSON.stringify(result.tools);
    expect(listed).not.toContain("$schema");
    expect(listed).toContain('"format":"date"');
    expect(listed).not.toContain("02-29");
    // Code-mode clients read the output schemas, not the server instructions: they say the totals
    // are per currency and may be converted. How is the client's call; the Worker has no rates.
    // Without "a rate you know" agents with no web access refuse to convert (eval, 2026-12-09).
    const outputs = Object.fromEntries(result.tools.map((tool) => [tool.name, tool.outputSchema?.properties ?? {}]));
    expect(outputs.finance_get_cash_flow?.totalsByCurrency?.description).toContain("for one figure, convert them at a rate you know or look up");
    expect(outputs.finance_get_spending_breakdown?.byCurrency?.description).toContain("for one figure, convert them at a rate you know or look up");
    expect(outputs.finance_get_balances?.balances?.description).toContain("for one figure, convert them at a rate you know or look up");
    const balances = result.tools.find(({ name }) => name === "finance_get_balances");
    expect(balances?.description).toContain("alternative measurements of the same money");
    expect(balances?.outputSchema?.properties?.balances?.items?.properties?.balanceType).toMatchObject({
      enum: expect.arrayContaining(["closing_booked", "interim_available", "instant"]),
    });
    const transactions = result.tools.find(({ name }) => name === "finance_list_transactions");
    expect(transactions?.inputSchema?.properties?.status?.enum).toEqual(["booked", "cancelled", "held", "other", "pending", "rejected", "scheduled"]);
    expect(transactions?.inputSchema?.properties?.dateFrom?.format).toBe("date");
    // The one tool with a page (MCP Apps); every other tool's answer is only read.
    expect(result.tools.filter((tool) => tool._meta?.ui !== undefined).map(({ name, _meta }) => [name, _meta?.ui?.resourceUri]))
      .toEqual(APPS.map(({ tool, uri }) => [tool, uri]));
    // The owner can open the chart from the host's own UI, which calls it with no arguments: none
    // is required.
    const chart = result.tools.find(({ name }) => name === "finance_show_spending");
    expect(chart?._meta?.ui?.entrypoints).toEqual([{ type: "global" }, { type: "thread" }]);
    expect(chart?._meta?.["openai/ui"]?.entrypoints).toEqual([{ type: "global" }, { type: "thread" }]);
    expect(chart?.inputSchema?.required ?? []).toEqual([]);
    for (const name of ["finance_get_cash_flow", "finance_get_spending_breakdown", "finance_list_recurring", "finance_review_activity"]) {
      const tool = result.tools.find((candidate) => candidate.name === name);
      expect(tool?.description).toContain("internal_transfer");
      expect(tool?.outputSchema?.properties?.complete?.description).toContain("lower bound");
    }
    expect(result.tools.find(({ name }) => name === "finance_list_accounts")?.inputSchema)
      .toMatchObject({ type: "object", additionalProperties: false });
  });

  it("tells clients how to use the tools together and how fresh the data is", async () => {
    const response = await fetchAuthenticated(mcpRequest(11, "server/discover", {}));
    const { result } = (await response.json()) as { result: { instructions?: string; _meta?: Record<string, unknown> } };
    expect(result.instructions).toContain("Start with finance_get_cash_flow");
    expect(result.instructions).toContain("Totals are per currency: never add two currencies as they are; for one figure, convert them at a rate you know or look up");
    expect(result.instructions).toContain("synced about every six hours");
    expect(result.instructions).toContain("Bank connections change only through finance_setup");
    // Claude Code keeps only the first 2048 characters, and the setup guidance comes last.
    expect(result.instructions!.length).toBeLessThanOrEqual(2048);
    expect(MAX_INSTRUCTIONS_LENGTH).toBe(2048);
    expect(result._meta?.["io.modelcontextprotocol/serverInfo"]).toMatchObject({ title: "Personal finance (EU and UK banks)" });
  });

  it("keeps the identity it stamps on every result small", async () => {
    const response = await fetchAuthenticated(mcpRequest(12, "tools/list", {}));
    const { result } = (await response.json()) as { result: { _meta?: Record<string, unknown> } };
    const identity = result._meta?.["io.modelcontextprotocol/serverInfo"];
    expect(identity).not.toHaveProperty("icons");
    expect(JSON.stringify(identity).length).toBeLessThan(1000);
  });

  it("declares what it serves as the spec asks, the Apps extension included, and no list changes it never sends", async () => {
    const response = await fetchAuthenticated(mcpRequest(13, "server/discover", {}));
    const { result } = (await response.json()) as { result: { capabilities: Record<string, unknown>; ttlMs?: number; cacheScope?: string } };
    expect(result.capabilities.extensions).toHaveProperty(["io.modelcontextprotocol/ui"]);
    for (const list of ["tools", "resources", "prompts"]) expect(result.capabilities[list]).toEqual({ listChanged: false });
    expect(result).toMatchObject({ ttlMs: 300_000, cacheScope: "private" });
  });

  it("serves the bank-connections skill, which clients load when a task needs it", async () => {
    const discover = await fetchAuthenticated(mcpRequest(15, "server/discover", {}));
    const { result: discovered } = (await discover.json()) as { result: { capabilities: { extensions?: Record<string, unknown>; resources?: unknown } } };
    expect(discovered.capabilities.extensions).toHaveProperty(["io.modelcontextprotocol/skills"]);
    expect(discovered.capabilities.resources).toBeDefined();

    const listed = await fetchAuthenticated(mcpRequest(16, "skills/list", {}));
    const { result } = (await listed.json()) as {
      result: { skills: Array<{ uri: string; frontmatter: { name: string; description: string }; resources: Array<{ uri: string; digest: string }> }> };
    };
    expect(result.skills.map(({ frontmatter }) => frontmatter.name)).toEqual(["bank-connections"]);
    const [skill] = result.skills;
    expect(skill!.uri).toBe("skill://bank-connections/SKILL.md");
    expect(skill!.frontmatter.description).toContain("reconnect");
    expect(skill!.resources[0]!.digest).toMatch(/^sha256:/);

    // Listed as a resource too, for clients without the skills extension.
    const resources = await fetchAuthenticated(mcpRequest(18, "resources/list", {}));
    const { result: resourceList } = (await resources.json()) as { result: { resources: Array<{ uri: string; description: string }> } };
    expect(resourceList.resources).toEqual([
      ...APPS.map(({ uri }) => expect.objectContaining({ uri })),
      expect.objectContaining({ uri: skill!.uri, description: skill!.frontmatter.description }),
    ]);

    const read = await fetchAuthenticated(mcpRequest(17, "resources/read", { uri: skill!.uri }, skill!.uri));
    const { result: file } = (await read.json()) as { result: { contents: Array<{ text: string }> } };
    expect(file.contents[0]!.text).toContain("## Renew a connection");
    // Every tool the skill names exists.
    for (const name of new Set(file.contents[0]!.text.match(/\bfinance_[a-z_]+/g))) {
      expect(MCP_OPERATIONS.map((operation) => operation.name)).toContain(name);
    }
  });

  it("serves the spending chart as one self-contained MCP App page", async () => {
    const { uri } = APPS.find(({ tool }) => tool === "finance_show_spending")!;
    const read = await fetchAuthenticated(mcpRequest(19, "resources/read", { uri }, uri));
    const { result } = (await read.json()) as {
      result: { contents: Array<{ uri: string; mimeType: string; text: string; _meta?: { ui?: { csp?: Record<string, unknown> } } }> };
    };
    const [page] = result.contents;
    expect(page).toMatchObject({ uri, mimeType: "text/html;profile=mcp-app", _meta: { ui: { csp: {} } } });
    expect(page!.text).toMatch(/^<!doctype html>/);
    // The script and styles are inline: the host's sandbox gets no network allowance, and
    // Access would refuse it anyway.
    expect(page!.text).toContain('<script type="module">');
    expect(page!.text).toContain("finance_show_spending");
    expect(page!.text).not.toMatch(/<script[^>]* src=|<link[^>]* href=|@import/);
    expect(page!.text.match(/<\/script>/g)).toHaveLength(1);
    expect(page!.text).toMatch(/<style>[^<]*\.card\{/);
    // A host fetches it before it shows anything.
    expect(page!.text.length).toBeLessThan(300_000);
  });

  it("offers prompts that fill in exact dates and the tools to call", async () => {
    onToday();
    const listed = await fetchAuthenticated(mcpRequest(13, "prompts/list", {}));
    const { result } = (await listed.json()) as { result: { prompts: Array<{ name: string }> } };
    expect(result.prompts.map(({ name }) => name)).toEqual(["monthly_review", "upcoming_payments", "anything_odd"]);

    const get = async (name: string, args: Record<string, string> = {}) => {
      const response = await fetchAuthenticated(mcpRequest(14, "prompts/get", { name, arguments: args }, name));
      return ((await response.json()) as { result: { messages: Array<{ content: { text: string } }> } }).result.messages[0]!.content.text;
    };
    // Last month by default; a month that is still running stops today.
    expect(await get("monthly_review")).toContain("dateFrom 2026-07-01, dateTo 2026-07-31");
    expect(await get("monthly_review", { month: "2026-08" })).toContain("dateFrom 2026-08-01, dateTo 2026-08-30");
    expect(await get("upcoming_payments")).toContain("upcomingUntil 2026-09-29");
    expect(await get("anything_odd", { days: "3" })).toContain("dateFrom 2026-08-28, dateTo 2026-08-30");
  });

  it("refuses MCP requests from another site's page", async () => {
    const request = mcpRequest(12, "tools/list", {});
    request.headers.set("Origin", "https://attacker.example");
    const response = await fetchAuthenticated(request);
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: "origin_not_allowed" });
  });

  it("keeps 2025-era requests as a compatibility fallback", async () => {
    const response = await fetchAuthenticated(new Request("https://localhost/mcp", {
      method: "POST",
      headers: { Accept: "application/json, text/event-stream", "Content-Type": "application/json", Host: "localhost" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
    }));
    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toContain("text/event-stream");
    // Tool results are never kept, whatever Cache-Control the MCP library set.
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    const data = (await response.text()).split("\n").find((line) => line.startsWith("data: "))?.slice("data: ".length);
    expect((JSON.parse(data ?? "null") as { result: { tools: unknown[] } }).result.tools).toHaveLength(16);
  });

  it("enforces the required 2026 request headers", async () => {
    const request = mcpRequest(9, "tools/list", {});
    request.headers.delete("Mcp-Method");
    const response = await fetchAuthenticated(request);
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: { code: -32020, data: { mismatch: { header: "(missing)" } } }, id: 9 });
  });

  it("rejects bad arguments before reading anything", async () => {
    const future = await callTool("finance_list_transactions", { accountId: INTESA, dateFrom: "9999-01-01", dateTo: "9999-01-02" });
    // The model learns today's date from the error, so its next call can be right.
    expect(future.content[0]?.text).toMatch(/dateFrom must not be in the future; today is \d{4}-\d{2}-\d{2} \(UTC\)/);
    // The tool list leaves zod's date pattern out; the input is still checked against it.
    const noSuchDay = await callTool("finance_list_transactions", { accountId: INTESA, dateFrom: "2026-02-29", dateTo: "2026-03-01" });
    expect(noSuchDay).toMatchObject({ isError: true });
    expect(noSuchDay.content[0]?.text).toContain("dateFrom");
    const oversized = await callTool("finance_list_accounts", { padding: Array.from({ length: 100 }, (_, index) => index) });
    expect(oversized).toMatchObject({ isError: true });
    expect(oversized.content[0]?.text).toContain("more than the maximum of 32 elements");
    // Ranges reach all the stored history, not a mistyped century.
    const tooLong = await callTool("finance_list_transactions", { accountId: INTESA, dateFrom: "1926-01-01", dateTo: "2026-01-01" });
    expect(tooLong.content[0]?.text).toContain("cannot exceed 3653 days");
    // Weeks are the one grouping that grows with the range.
    const weekly = await callTool("finance_get_cash_flow", { dateFrom: "2025-01-01", dateTo: "2026-06-30", groupBy: "week" });
    expect(weekly.content[0]?.text).toContain("Weeks cover at most 366 days");
  });

  it("counts both ends of a range: a backwards one is refused, a leap year fits in weeks", async () => {
    const backwards = await callTool("finance_list_transactions", { accountId: INTESA, dateFrom: "2026-08-02", dateTo: "2026-08-01" });
    expect(backwards.content[0]?.text).toContain("dateTo must not precede dateFrom");
    const oneDay = await callTool("finance_list_transactions", { accountId: INTESA, dateFrom: "2026-08-01", dateTo: "2026-08-01" });
    // Refused only for having no stored data: the range itself is valid.
    expect(oneDay.content[0]?.text).not.toContain("Invalid arguments");
    // 2024 has 366 days: the most weeks may cover. One day more is refused by week, not by month.
    const leapYear = await callTool("finance_get_cash_flow", { dateFrom: "2024-01-01", dateTo: "2024-12-31", groupBy: "week" });
    expect(leapYear.content[0]?.text).not.toContain("Invalid arguments");
    const dayMore = { dateFrom: "2024-01-01", dateTo: "2025-01-01" };
    expect((await callTool("finance_get_cash_flow", { ...dayMore, groupBy: "week" })).content[0]?.text).toContain("Weeks cover at most 366 days");
    expect((await callTool("finance_get_cash_flow", { ...dayMore, groupBy: "month" })).content[0]?.text).not.toContain("Invalid arguments");
  });

  it("rejects oversized MCP request bodies before parsing", async () => {
    const response = await fetchAuthenticated(mcpRequest(4, "tools/call", {
      name: "finance_search_transactions",
      arguments: { dateFrom: "2026-08-01", dateTo: "2026-08-24", query: "x".repeat(70 * 1024) },
    }, "finance_search_transactions"));
    expect(response.status).toBe(413);
  });
});

describe("tools on the stored history", () => {
  it("lists accounts, connections and balances as of the last sync", async () => {
    await seed([
      { accountId: INTESA, balances: [{ amount: "250.00", balanceType: "interim_available" }] },
      { accountId: REVOLUT, institution: "Revolut", currency: "GBP", unsynced: true },
    ]);
    const accounts = await callTool("finance_list_accounts");
    expect(accounts.structuredContent).toMatchObject({
      accounts: [{ accountId: INTESA, currency: "EUR" }, { accountId: REVOLUT, institution: "Revolut", currency: "GBP" }],
      connections: [{ institution: "Intesa Sanpaolo", state: "active" }, { institution: "Revolut", state: "active" }],
      dataAsOf: new Date(SYNCED_AT).toISOString(),
    });
    expect((await callTool("finance_get_balances")).structuredContent).toEqual({
      balances: [expect.objectContaining({ accountId: INTESA, amount: "250.00", balanceType: "interim_available" })],
      errors: [expect.objectContaining({ accountId: REVOLUT, code: "not_synced" })],
      dataAsOf: new Date(SYNCED_AT).toISOString(),
    });
  });

  it("answers cash flow by transaction date and keeps transfers between own accounts out", async () => {
    onToday();
    await seed([
      { accountId: INTESA, transactions: [
        { amount: "5.00", transactionDate: "2026-08-22", bookingDate: "2026-08-24", counterparty: "Esempio Group S.r.l." },
        { amount: "50.00", bookingDate: "2026-08-24", description: "PAGAMENTO POS EFFETTUATO IL 25/08/2026 MEDIANTE LA CARTA 1234 XXXX XXXX XX56 PRESSO REVOLUT" },
        { amount: "1000.00", direction: "credit", bookingDate: "2026-08-24", counterparty: "Example Employer" },
      ] },
      { accountId: REVOLUT, institution: "Revolut", transactions: [
        { amount: "0.00", bookingDate: "2026-08-24" },
        { amount: "3.70", status: "pending", bookingDate: "2026-08-24", counterparty: "Bar Alta Porta" },
        { amount: "50.00", direction: "credit", description: "Top-Up by *5678", bookingDate: "2026-08-25" },
      ] },
    ]);
    const { structuredContent } = await callTool("finance_get_cash_flow", { dateFrom: "2026-08-24", dateTo: "2026-08-25", groupBy: "none" });
    expect(structuredContent).toEqual({
      totalsByCurrency: { EUR: {
        income: "1000.00", spending: "3.70", refunds: "0.00", net: "996.30",
        transfersBetweenOwnAccounts: { in: "50.00", out: "50.00" }, transactions: 4,
      } },
      complete: true,
      incompleteReasons: [],
      dataAsOf: new Date(SYNCED_AT).toISOString(),
    });
    // The purchase dated 22 August is outside the range even though it was booked on the 24th.
    expect(JSON.stringify(structuredContent)).not.toContain("Esempio Group");
  });

  it("names only the accounts whose history starts late, so other currencies stay whole", async () => {
    onToday();
    await seed([
      { accountId: INTESA, coverageFrom: "2025-09-01", transactions: [{ amount: "20.00", transactionDate: "2026-03-02", counterparty: "Iper Esempio" }] },
      { accountId: REVOLUT, institution: "Starling", currency: "GBP", coverageFrom: "2026-08-10", transactions: [{ amount: "5.00", currency: "GBP", transactionDate: "2026-08-20", counterparty: "Pret" }] },
    ]);
    const { structuredContent } = await callTool("finance_get_cash_flow", { dateFrom: "2026-01-01", dateTo: "2026-08-30", groupBy: "none" });
    expect(structuredContent).toMatchObject({
      totalsByCurrency: { EUR: { spending: "20.00" }, GBP: { spending: "5.00" } },
      complete: false,
      incompleteReasons: ["history_unavailable"],
      lateAccounts: [{ accountId: REVOLUT, institution: "Starling", currency: "GBP", storedFrom: "2026-08-10" }],
    });
    expect(structuredContent).not.toHaveProperty("dataStartsOn");
    // From after every account's start, nothing is late.
    const later = await callTool("finance_get_cash_flow", { dateFrom: "2026-08-10", dateTo: "2026-08-30", groupBy: "none" });
    expect(later.structuredContent).toMatchObject({ complete: true, incompleteReasons: [] });
    expect(later.structuredContent).not.toHaveProperty("lateAccounts");
  });

  it("says which days are unknown and which accounts are missing", async () => {
    onToday();
    await seed([
      { accountId: INTESA, coverageFrom: "2026-08-10", transactions: [{ amount: "8.00", transactionDate: "2026-08-20", counterparty: "Cinema" }] },
      { accountId: REVOLUT, institution: "Revolut", unsynced: true },
    ]);
    const { structuredContent } = await callTool("finance_get_cash_flow", { dateFrom: "2026-08-01", dateTo: "2026-08-30", groupBy: "none" });
    expect(structuredContent).toMatchObject({
      totalsByCurrency: { EUR: { spending: "8.00", transactions: 1 } },
      complete: false,
      incompleteReasons: ["history_unavailable", "not_synced"],
      lateAccounts: [{ accountId: INTESA, currency: "EUR", storedFrom: "2026-08-10" }],
      accountErrors: [{ accountId: REVOLUT, institution: "Revolut", code: "not_synced" }],
    });
  });

  it("counts booked, pending and held money and reports what it had to leave out", async () => {
    onToday();
    await seed([{ accountId: INTESA, transactions: [
      { amount: "10.00", transactionDate: "2026-08-22", bookingDate: "2026-08-25" },
      { amount: "2.00", bookingDate: "2026-08-22", valueDate: "2026-08-20" },
      { amount: "3.00", status: "held", transactionDate: "2026-08-22" },
      { amount: "4.00", status: "pending", transactionDate: "2026-08-22" },
      { amount: "500.00", status: "other", transactionDate: "2026-08-22" },
      { amount: "600.00" },
      ...(["cancelled", "rejected", "scheduled"] as const).map((status) => ({ amount: "700.00", status, transactionDate: "2026-08-22" })),
      { amount: "12345678901234567890.12", direction: "credit", transactionDate: "2026-08-22" },
    ] }]);
    const { structuredContent } = await callTool("finance_get_cash_flow", { dateFrom: "2026-08-01", dateTo: "2026-08-24", groupBy: "none" });
    expect(structuredContent).toMatchObject({
      complete: false,
      incompleteReasons: ["missing_dates", "unknown_status"],
      totalsByCurrency: { EUR: { income: "12345678901234567890.12", spending: "19.00", net: "12345678901234567871.12", transactions: 5 } },
    });
  });

  it("groups spending by normalized payee, with refunds and drill-down keys", async () => {
    onToday();
    const card = (amount: string, date: string, merchant: string) => ({
      amount, bookingDate: date,
      description: `PAGAMENTO POS EFFETTUATO IL 20/08/2026 ALLE ORE 09:42 MEDIANTE LA CARTA 1234 XXXX XXXX XX56 PRESSO ${merchant}`,
    });
    await seed([{ accountId: INTESA, transactions: [
      card("20.00", "2026-08-20", "SUPERMERCATO ESEMPIO"),
      card("15.50", "2026-08-21", "SUPERMERCATO ESEMPIO"),
      card("60.00", "2026-08-22", "SQSP* DOMAIN#123456789 NEW YORK"),
      { amount: "5.50", direction: "credit", bookingDate: "2026-08-23", description: "Rimborso SUPERMERCATO ESEMPIO" },
    ] }]);
    const top = await callTool("finance_get_spending_breakdown", { dateFrom: "2026-08-01", dateTo: "2026-08-30", limit: 1 });
    expect(top.structuredContent).toMatchObject({
      byCurrency: { EUR: {
        total: "95.50",
        count: 3,
        groups: [{ key: "sqsp domain new york", label: "SQSP DOMAIN NEW YORK", total: "60.00", count: 1, sharePercent: "62.8" }],
        otherGroups: { groups: 1, total: "35.50", count: 2 },
      } },
      complete: true,
    });
    // The chart's tool answers the same, with its own defaults (against the period before), and
    // says what it shows.
    const chart = await callTool("finance_show_spending", { dateFrom: "2026-08-01", dateTo: "2026-08-30", groupBy: "payee" });
    const shown = { dateFrom: "2026-08-01", dateTo: "2026-08-30", groupBy: "payee", direction: "out", compareTo: "previous_period" };
    expect(chart.structuredContent).toMatchObject({
      byCurrency: { EUR: { total: "95.50", count: 3, comparisonTotal: "0.00", groups: [{ key: "sqsp domain new york" }, { key: "supermercato esempio" }] } },
      shown,
    });
    expect(chart.structuredContent).toEqual({
      ...(await callTool("finance_get_spending_breakdown", { ...shown, limit: 12 })).structuredContent,
      shown,
    });
    // With no arguments, as a host opens it from its entrypoints: this month so far, by category.
    expect((await callTool("finance_show_spending", {})).structuredContent).toMatchObject({ shown: { ...shown, groupBy: "category" } });
    // Opening a group in the chart searches with the page's own arguments: it finds the group's
    // payments and the refunds it counts as refunded.
    for (const groupBy of ["payee", "category"] as const) {
      // Typed as the page reads it (test/app-contract.test.ts holds the two together).
      const answer = (await callTool("finance_show_spending", { dateFrom: "2026-08-01", dateTo: "2026-08-30", groupBy })).structuredContent as unknown as Breakdown;
      for (const group of answer.byCurrency.EUR!.groups) {
        const found = (await callTool("finance_search_transactions", searchArguments(answer.shown, group, 25))).structuredContent.transactions ?? [];
        const refunds = found.filter(({ kind }) => kind === "refund");
        expect({ payments: found.length - refunds.length, refunded: refunds.reduce((sum, { amount }) => sum + Number(amount), 0).toFixed(2) }, `${groupBy} ${group.key}`)
          .toEqual({ payments: group.count, refunded: group.refunded ?? "0.00" });
      }
    }
    const search = await callTool("finance_search_transactions", { dateFrom: "2026-08-01", dateTo: "2026-08-30", payeeKey: "Supermercato Esempio" });
    expect(search.structuredContent.transactions?.map(({ amount, payeeKey }) => ({ amount, payeeKey }))).toEqual([
      { amount: "15.50", payeeKey: "supermercato esempio" },
      { amount: "20.00", payeeKey: "supermercato esempio" },
    ]);
    expect(search.structuredContent.complete).toBe(true);
  });

  it("shows a card refund naming the owner under the shop, whatever range is read", async () => {
    onToday();
    await seed([{ accountId: INTESA, name: "Jane Example", transactions: [
      { amount: "22.76", bookingDate: "2026-07-20", counterparty: "Newshop.com" },
      { amount: "22.76", direction: "credit", bookingDate: "2026-08-20", counterparty: "JANE EXAMPLE", description: "Refund from newshop.com", bankTransactionCode: "CARD_REFUND" },
    ] }]);
    // The payment is a month before the range: the refund still finds it.
    const range = { dateFrom: "2026-08-01", dateTo: "2026-08-30" };
    const page = await callTool("finance_list_transactions", range);
    // No bank name to keep apart: the refund counts under the shop by matching, not by a same-payee decision.
    expect(page.structuredContent.transactions?.map(({ payee, bankPayee }) => [payee, bankPayee])).toEqual([
      ["Newshop.com", undefined],
    ]);
    const search = await callTool("finance_search_transactions", { ...range, payeeKey: "newshop com" });
    expect(search.structuredContent.transactions?.map(({ amount, direction }) => [amount, direction])).toEqual([["22.76", "credit"]]);
  });

  it("merges payees last paid long ago, as the app lists the whole history", async () => {
    onToday();
    await seed([{ accountId: INTESA, transactions: [
      { amount: "12.00", bookingDate: shiftMonths(TODAY, -20), counterparty: "Old Gym Milano" },
      { amount: "12.00", bookingDate: shiftMonths(TODAY, -19), counterparty: "OLD GYM SRL" },
    ] }]);
    const merged = await callTool("finance_set_same_payee", { payeeKey: "old gym", sameAsKey: "Old Gym Milano" });
    expect(merged.structuredContent).toEqual({ payeeKey: "old gym", sameAsKey: "old gym milano" });
  });

  it("lets the owner count one payee under another and keep them apart again", async () => {
    onToday();
    await seed([{ accountId: INTESA, transactions: [
      { amount: "5.99", bookingDate: "2026-08-02", counterparty: "Ricariche Esempio Mobile" },
      { amount: "5.99", bookingDate: "2026-08-20", counterparty: "RICARICHE ESEMPIO MOB MILANO" },
    ] }]);
    const merged = await callTool("finance_set_same_payee", { payeeKey: "ricariche esempio mob milano", sameAsKey: "Ricariche Esempio Mobile" });
    expect(merged.structuredContent).toEqual({ payeeKey: "ricariche esempio mob milano", sameAsKey: "ricariche esempio mobile" });

    const listed = await callTool("finance_list_payee_categories", {});
    expect(listed.structuredContent).toMatchObject({ payees: [{
      payeeKey: "ricariche esempio mobile", transactions: 2,
      // A model reads each other name as just the name, which works as its key.
      alsoKnownAs: ["RICARICHE ESEMPIO MOB MILANO"],
    }] });
    // The old key, from a link made before, finds both; the list shows the payee they count under.
    const search = await callTool("finance_search_transactions", { dateFrom: "2026-08-01", dateTo: "2026-08-30", payeeKey: "ricariche esempio mob milano" });
    expect(search.structuredContent.transactions?.map(({ payeeKey }) => payeeKey)).toEqual(["ricariche esempio mobile", "ricariche esempio mobile"]);
    const page = await callTool("finance_list_transactions", { dateFrom: "2026-08-01", dateTo: "2026-08-30" });
    expect(page.structuredContent.transactions?.map(({ payee }) => payee)).toEqual(["Ricariche Esempio Mobile", "Ricariche Esempio Mobile"]);
    // The merged name is kept on its transaction, to keep it apart from there.
    expect(page.structuredContent.transactions?.map(({ bankPayee }) => bankPayee)).toEqual([
      { payeeKey: "ricariche esempio mob milano", payee: "RICARICHE ESEMPIO MOB MILANO" }, undefined,
    ]);

    const loop = await callTool("finance_set_same_payee", { payeeKey: "ricariche esempio mobile", sameAsKey: "ricariche esempio mob milano" });
    expect(loop.isError).toBe(true);
    // The key a transaction shows is the payee names count under: keeping it apart names the merged ones instead.
    const head = await callTool("finance_set_same_payee", { payeeKey: "ricariche esempio mobile", sameAsKey: null });
    expect(head.isError).toBe(true);
    expect(JSON.stringify(head.content)).toContain("ricariche esempio mob milano");

    // Kept apart by the name as alsoKnownAs gives it.
    expect((await callTool("finance_set_same_payee", { payeeKey: "RICARICHE ESEMPIO MOB MILANO", sameAsKey: null })).structuredContent)
      .toEqual({ payeeKey: "ricariche esempio mob milano", sameAsKey: null });
    const apart = await callTool("finance_list_payee_categories", {});
    const payees = (apart.structuredContent as { payees: Array<{ payeeKey: string }> }).payees;
    expect(payees.map(({ payeeKey }) => payeeKey).sort()).toEqual(["ricariche esempio mob milano", "ricariche esempio mobile"]);
  });

  it("takes a payee paid only under its other names as the one to merge into", async () => {
    onToday();
    await seed([{ accountId: INTESA, transactions: [
      { amount: "5.99", bookingDate: "2026-08-02", counterparty: "RICARICHE ESEMPIO MOB MILANO" },
      { amount: "5.99", bookingDate: "2026-08-20", counterparty: "RICARICHE ESEMPIO MOB ROMA" },
    ] }]);
    // The owner names a payee no bank wrote in the period, then merges a second name into it.
    await openStore().saveSamePayees([{
      payeeKey: "ricariche esempio mob milano", payee: "RICARICHE ESEMPIO MOB MILANO", sameAsKey: "ricariche esempio mobile", sameAs: "Ricariche Esempio Mobile",
      same: true, source: "you", decidedAt: 1,
    }]);
    const merged = await callTool("finance_set_same_payee", { payeeKey: "ricariche esempio mob roma", sameAsKey: "ricariche esempio mobile" });
    expect(merged.structuredContent).toEqual({ payeeKey: "ricariche esempio mob roma", sameAsKey: "ricariche esempio mobile" });
  });

  it("lists payees that send money with their income category, and money back leaves income for refunds", async () => {
    onToday();
    await seed([{ accountId: INTESA, transactions: [
      { amount: "1500.00", direction: "credit", bookingDate: "2026-08-20", counterparty: "Example Employer" },
      { amount: "5.00", direction: "credit", bookingDate: "2026-08-21", counterparty: "Example Referral Club" },
      { amount: "12.00", bookingDate: "2026-08-22", counterparty: "Panificio Categoria" },
    ] }]);
    const listed = await callTool("finance_list_payee_categories", { direction: "in" });
    expect(listed.structuredContent).toMatchObject({
      payees: [
        { payeeKey: "example employer", category: "uncategorised", transactions: 1 },
        { payeeKey: "example referral club", category: "uncategorised", transactions: 1 },
      ],
      totals: { payees: 2, undecided: 2 },
    });
    // A spending category is refused for income, and the other way round.
    expect((await callTool("finance_set_payee_category", { payeeKey: "example employer", direction: "in", category: "groceries" })).isError).toBe(true);
    expect((await callTool("finance_set_payee_category", { payeeKey: "panificio categoria", category: "work" })).isError).toBe(true);

    const set = await callTool("finance_set_payee_category", { payeeKey: "Example Referral Club", direction: "in", category: "money_back" });
    expect(set.structuredContent).toEqual({ payeeKey: "example referral club", direction: "in", category: "money_back", source: "you" });
    await callTool("finance_set_payee_category", { payeeKey: "example employer", direction: "in", category: "work" });

    const flow = await callTool("finance_get_cash_flow", { dateFrom: "2026-08-01", dateTo: "2026-08-30", groupBy: "none" });
    expect(flow.structuredContent).toMatchObject({ totalsByCurrency: { EUR: { income: "1500.00", refunds: "5.00", spending: "12.00" } } });
    const breakdown = await callTool("finance_get_spending_breakdown", { dateFrom: "2026-08-01", dateTo: "2026-08-30", direction: "in", groupBy: "category" });
    expect(breakdown.structuredContent).toMatchObject({ byCurrency: { EUR: { total: "1500.00", groups: [{ key: "work", total: "1500.00" }] } } });
    // Still listed, so the owner can see and change it.
    expect((await callTool("finance_list_payee_categories", { direction: "in" })).structuredContent).toMatchObject({ totals: { payees: 2, byYou: 2 } });
    const transactions = await callTool("finance_list_transactions", { dateFrom: "2026-08-21", dateTo: "2026-08-21" });
    expect(transactions.structuredContent).toMatchObject({
      transactions: [{ kind: "refund", category: "money_back", payeeIncomeCategory: { category: "money_back", source: "you" } }],
    });
  });

  it("lists at most 150 payees to a model, and up to 1000 to the app", async () => {
    onToday();
    await seed([{ accountId: INTESA, transactions: [{ amount: "12.00", bookingDate: "2026-08-20", counterparty: "Panificio Categoria" }] }]);
    expect((await callTool("finance_list_payee_categories", { limit: 151 })).isError).toBe(true);
    expect((await callTool("finance_list_payee_categories", { limit: 150 })).structuredContent).toMatchObject({ totals: { payees: 1 } });
    const app = await fetchAuthenticated(new Request("https://finance.test/api/v1/payees?limit=1000"));
    expect(app.status).toBe(200);
    expect(await app.json()).toMatchObject({ totals: { payees: 1 } });
  });

  it("lets the owner set payee categories, which the breakdown groups by and transfers leave spending", async () => {
    onToday();
    await seed([{ accountId: INTESA, transactions: [
      { amount: "12.00", bookingDate: "2026-08-20", counterparty: "Panificio Categoria" },
      { amount: "8.00", bookingDate: "2026-08-21", counterparty: "Panificio Categoria" },
      { amount: "500.00", bookingDate: "2026-08-22", counterparty: "Salvadanaio Proprio" },
    ] }]);
    const before = await callTool("finance_list_payee_categories", { filter: "undecided" });
    expect(before.structuredContent).toMatchObject({
      payees: [
        { payeeKey: "panificio categoria", category: "uncategorised", transactions: 2 },
        { payeeKey: "salvadanaio proprio", category: "uncategorised", transactions: 1 },
      ],
      totals: { payees: 2, byYou: 0, byModel: 0, undecided: 2 },
    });

    const set = await callTool("finance_set_payee_category", { payeeKey: "Panificio Categoria", category: "groceries" });
    expect(set.structuredContent).toEqual({ payeeKey: "panificio categoria", direction: "out", category: "groceries", source: "you" });
    await callTool("finance_set_payee_category", { payeeKey: "salvadanaio proprio", category: "transfers" });

    const breakdown = await callTool("finance_get_spending_breakdown", { dateFrom: "2026-08-01", dateTo: "2026-08-30", groupBy: "category" });
    expect(breakdown.structuredContent).toMatchObject({
      byCurrency: { EUR: { total: "20.00", count: 2, groups: [{ key: "groceries", total: "20.00", count: 2 }] } },
    });
    const after = await callTool("finance_list_payee_categories", {});
    expect(after.structuredContent).toMatchObject({ totals: { payees: 2, byYou: 2, undecided: 0 } });
    // Each listed or searched transaction carries its payee's category, so a client needs no payee list.
    const listed = await callTool("finance_list_transactions", { dateFrom: "2026-08-20", dateTo: "2026-08-20" });
    expect(listed.structuredContent).toMatchObject({
      transactions: [{ payeeKey: "panificio categoria", payeeCategory: { category: "groceries", source: "you" } }],
    });
    const searched = await callTool("finance_search_transactions", { dateFrom: "2026-08-01", dateTo: "2026-08-30", query: "panificio" });
    expect(searched.structuredContent).toMatchObject({
      transactions: [{ payeeCategory: { category: "groceries" } }, { payeeCategory: { category: "groceries" } }],
    });

    // The model's unsure answers are listed for review, though they do not apply. (Decided
    // after the owner's answer: an older decision never replaces a newer one.)
    await openStore().savePayeeCategories("out", [{
      payeeKey: "salvadanaio proprio", category: "people", source: "model", confidence: 0.2, probabilities: { people: 0.2 },
      version: CATEGORY_VERSION, basedOnTransactions: 1, decidedAt: Date.now() + 1,
    }]);
    const review = await callTool("finance_list_payee_categories", { filter: "model" });
    expect(review.structuredContent).toMatchObject({
      payees: [{ payeeKey: "salvadanaio proprio", category: "uncategorised", modelChoice: "people", confidence: 0.2 }],
    });
    const unsure = await callTool("finance_list_transactions", { dateFrom: "2026-08-22", dateTo: "2026-08-22" });
    expect((unsure.structuredContent as { transactions: object[] }).transactions[0]).not.toHaveProperty("payeeCategory");

    await callTool("finance_set_payee_category", { payeeKey: "salvadanaio proprio", category: null });
    const handedBack = await callTool("finance_list_payee_categories", { filter: "undecided" });
    expect(handedBack.structuredContent).toMatchObject({ payees: [{ payeeKey: "salvadanaio proprio" }] });
  });

  it("gives recurring payments their price steps, and lists ones that stopped lately", async () => {
    onToday();
    await seed([{ accountId: INTESA, coverageFrom: "2025-09-01", transactions: [
      // A subscription whose price went up after three equal payments.
      ...["2026-02-05", "2026-03-05", "2026-04-05", "2026-05-05", "2026-06-05", "2026-07-05", "2026-08-05"].map((date, index) =>
        ({ amount: index < 3 ? "9.99" : "12.99", bookingDate: date, counterparty: "Streamly" })),
      // A usage bill that differs every month: no steady price to change from.
      ...([["2026-04-01", "2.10"], ["2026-05-01", "3.40"], ["2026-06-01", "1.95"], ["2026-07-01", "4.20"], ["2026-08-01", "2.75"]] as const).map(([date, amount]) =>
        ({ amount, bookingDate: date, counterparty: "Cloud Hosting" })),
      // Stopped in June: recently enough to list without includeStopped.
      ...["2026-02-12", "2026-03-12", "2026-04-12", "2026-05-12", "2026-06-12"].map((date) => ({ amount: "20.00", bookingDate: date, counterparty: "Chatbot Plus" })),
      // Stopped a year ago: only with includeStopped.
      ...["2025-09-20", "2025-10-20", "2025-11-20"].map((date) => ({ amount: "7.00", bookingDate: date, counterparty: "Old Magazine" })),
    ] }]);
    const { structuredContent } = await callTool("finance_list_recurring", {});
    const recurring = (structuredContent as { recurring: Array<{ payee: string; status: string; priceChanges?: unknown }> }).recurring;
    expect(recurring.map(({ payee, status }) => `${payee} ${status}`)).toEqual(["Streamly active", "Cloud Hosting active", "Chatbot Plus stopped"]);
    expect(recurring[0]).toMatchObject({ priceChanges: [{ date: "2026-05-05", from: "9.99", to: "12.99" }] });
    expect(recurring[1]).not.toHaveProperty("priceChanges");
    // A stopped payment never counts in the monthly total: Streamly's 12.99 and the bill's 2.75 (medians).
    expect(structuredContent).toMatchObject({ monthlyByCurrency: { EUR: { out: "15.74" } } });
    const all = await callTool("finance_list_recurring", { includeStopped: true });
    expect((all.structuredContent as { recurring: Array<{ payee: string }> }).recurring.map(({ payee }) => payee)).toContain("Old Magazine");
  });

  it("lists active recurring payments and what is due before a date", async () => {
    onToday();
    await seed([{ accountId: INTESA, institution: "Revolut", coverageFrom: "2026-05-05", transactions:
      ["2026-05-05", "2026-06-05", "2026-07-05", "2026-08-05"].map((date, index) =>
        ({ amount: index === 3 ? "12.99" : "9.99", bookingDate: date, counterparty: `Streamly*${index}A7F2` })),
    }]);
    const { structuredContent } = await callTool("finance_list_recurring", { lookbackMonths: 6, upcomingUntil: "2026-10-10" });
    expect(structuredContent).toMatchObject({
      recurring: [{ payee: "Streamly", cadence: "monthly", typicalAmount: "12.99", lastAmount: "12.99", trend: "rising",
        nextExpectedDate: "2026-09-05", status: "active", occurrences: 4 }],
      monthlyByCurrency: { EUR: { out: "12.99", in: "0.00" } },
      upcoming: [{ date: "2026-09-05", payee: "Streamly", amount: "12.99" }, { date: "2026-10-05", payee: "Streamly", amount: "12.99" }],
      // Six months were asked for; the stored history starts in May.
      complete: false,
      incompleteReasons: ["history_unavailable"],
      lateAccounts: [{ accountId: INTESA, institution: "Revolut", storedFrom: "2026-05-05" }],
    });
    // By default a yearly cycle is needed: four months of history are short of it.
    expect((await callTool("finance_list_recurring", {})).structuredContent).toMatchObject({
      complete: false,
      incompleteReasons: ["history_unavailable"],
    });
  });

  it("reads the whole history by default, so a yearly payment paid twice is found at its current price", async () => {
    onToday();
    // A plan fee paid yearly since 2023, raised in 2025, and a phone top-up every month this year.
    await seed([{ accountId: INTESA, institution: "Revolut", coverageFrom: "2023-01-01", transactions: [
      ...[["2023-08-15", "80.00"], ["2024-08-15", "80.00"], ["2025-08-15", "100.00"]].map(([date, amount]) =>
        ({ amount: amount!, bookingDate: date!, counterparty: "Premium plan fee" })),
      ...["2026-05-29", "2026-06-29", "2026-07-29", "2026-08-29"].map((date) => ({ amount: "5.99", bookingDate: date, counterparty: "Go Mobile" })),
    ] }]);
    const { structuredContent } = await callTool("finance_list_recurring", {});
    expect(structuredContent).toMatchObject({
      recurring: [
        { payee: "Premium plan fee", cadence: "yearly", typicalAmount: "100.00", monthlyEquivalent: "8.33", occurrences: 3 },
        { payee: "Go Mobile", cadence: "monthly", typicalAmount: "5.99" },
      ],
      monthlyByCurrency: { EUR: { out: "14.32", in: "0.00" } },
      // The account holds more than the year and a fortnight a yearly payment needs.
      complete: true,
    });
    // Asked for twelve months, the 2025 fee alone is not a schedule.
    const year = await callTool("finance_list_recurring", { lookbackMonths: 12 });
    expect((year.structuredContent as { recurring: Array<{ payee: string }> }).recurring.map(({ payee }) => payee)).toEqual(["Go Mobile"]);
  });

  it("searches text in descriptions, references and the bank's classification", async () => {
    onToday();
    await seed([{ accountId: INTESA, transactions: [
      { transactionDate: "2026-08-10", reference: "invoice-2", bankTransactionDescription: "Transfer received", description: "Example purchase" },
      { transactionDate: "2026-08-11", description: "Example purchase" },
    ] }]);
    for (const query of ["invoice-2", "transfer received"]) {
      const { structuredContent } = await callTool("finance_search_transactions", { dateFrom: "2026-08-01", dateTo: "2026-08-24", query });
      // The bank's entry reference is searched, though pages leave it out.
      expect(structuredContent).toMatchObject({ transactions: [{ transactionDate: "2026-08-10" }], complete: true });
      expect(structuredContent.transactions?.[0]).not.toHaveProperty("reference");
    }
    // Matches past limit come in the next page; complete is about coverage only.
    const search = { dateFrom: "2026-08-01", dateTo: "2026-08-24", query: "example", limit: 1 };
    const first = await callTool("finance_search_transactions", search);
    expect(first.structuredContent).toMatchObject({ transactions: [{ transactionDate: "2026-08-11" }], complete: true });
    const second = await callTool("finance_search_transactions", { ...search, cursor: first.structuredContent.nextCursor });
    expect(second.structuredContent).toMatchObject({ transactions: [{ transactionDate: "2026-08-10" }], complete: true });
    expect(second.structuredContent.nextCursor).toBeUndefined();
    // A cursor continues only the call it came from.
    const otherQuery = await callTool("finance_search_transactions", { ...search, query: "purchase", cursor: first.structuredContent.nextCursor });
    expect(otherQuery.content[0]?.text).toContain("does not match the current filters");
    const otherTool = await callTool("finance_list_transactions", { dateFrom: "2026-08-01", dateTo: "2026-08-24", limit: 1, cursor: first.structuredContent.nextCursor });
    expect(otherTool.content[0]?.text).toContain("does not match the current filters");
  });

  it("searches the way the analysis counts, so payee and category groups list in full", async () => {
    onToday();
    await seed([{ accountId: INTESA, transactions: [
      ...["2026-08-10", "2026-08-11", "2026-08-12"].map((date) => ({ amount: "3.00", bookingDate: date, counterparty: "Bar Pagine" })),
      // Bought in July, booked in August: the analysis dates it in July, so August leaves it out.
      { amount: "9.00", transactionDate: "2026-07-31", bookingDate: "2026-08-02", counterparty: "Bar Pagine" },
      { amount: "40.00", bookingDate: "2026-08-15", counterparty: "Ferramenta Nuova" },
      { amount: "2.00", bookingDate: "2026-08-16", description: "Commissione bonifico" },
    ] }]);
    await callTool("finance_set_payee_category", { payeeKey: "Bar Pagine", category: "eating_out" });
    const range = { dateFrom: "2026-08-01", dateTo: "2026-08-30" };
    const breakdown = await callTool("finance_get_spending_breakdown", { ...range, groupBy: "category" });
    expect(breakdown.structuredContent).toMatchObject({
      byCurrency: { EUR: { groups: expect.arrayContaining([expect.objectContaining({ key: "eating_out", count: 3 })]) } },
    });

    const search = { ...range, category: "eating_out", limit: 2 };
    const first = await callTool("finance_search_transactions", search);
    const rest = await callTool("finance_search_transactions", { ...search, cursor: first.structuredContent.nextCursor });
    expect([...first.structuredContent.transactions!, ...rest.structuredContent.transactions!].map(({ bookingDate }) => bookingDate))
      .toEqual(["2026-08-12", "2026-08-11", "2026-08-10"]);
    expect(rest.structuredContent).toMatchObject({ complete: true, incompleteReasons: [] });
    // A category change moves rows between pages, so a cursor from before it is refused.
    await callTool("finance_set_payee_category", { payeeKey: "Ferramenta Nuova", category: "eating_out" });
    const stale = await callTool("finance_search_transactions", { ...search, cursor: first.structuredContent.nextCursor });
    expect(stale.content[0]?.text).toContain("changed since the previous page");
    await callTool("finance_set_payee_category", { payeeKey: "Ferramenta Nuova", category: null });
    // A payee drill-down follows the same dates.
    const payee = await callTool("finance_search_transactions", { ...range, payeeKey: "Bar Pagine" });
    expect(payee.structuredContent.transactions?.map(({ amount }) => amount)).toEqual(["3.00", "3.00", "3.00"]);

    const uncategorised = await callTool("finance_search_transactions", { ...range, category: "uncategorised" });
    expect(uncategorised.structuredContent.transactions?.map(({ payeeKey }) => payeeKey)).toEqual(["ferramenta nuova"]);
    // Categories that follow from the kind work too, alone or with text.
    const fees = await callTool("finance_search_transactions", { ...range, category: "fees", query: "bonifico" });
    expect(fees.structuredContent.transactions?.map(({ amount }) => amount)).toEqual(["2.00"]);
    const nothing = await callTool("finance_search_transactions", range);
    expect(nothing.content[0]?.text).toContain("Give a query");
  });

  it("lists every account's transactions together, naming accounts not synced yet", async () => {
    onToday();
    await seed([
      { accountId: INTESA, transactions: [{ transactionDate: "2026-08-12", reference: "intesa" }] },
      { accountId: REVOLUT, institution: "Revolut", transactions: [{ transactionDate: "2026-08-14", reference: "revolut" }] },
      { accountId: "55555555-5555-4555-8555-555555555555", institution: "Not Yet", unsynced: true },
    ]);
    const { structuredContent } = await callTool("finance_list_transactions", { dateFrom: "2026-08-01", dateTo: "2026-08-30" });
    expect(structuredContent.transactions?.map(({ transactionDate, accountId }) => [transactionDate, accountId])).toEqual([["2026-08-14", REVOLUT], ["2026-08-12", INTESA]]);
    expect(structuredContent).toMatchObject({ accountErrors: [{ institution: "Not Yet", code: "not_synced" }] });
  });

  it("matches a transfer whose other leg falls just outside the range", async () => {
    onToday();
    await seed([
      { accountId: INTESA, transactions: [{ amount: "50.00", bookingDate: "2026-08-25", description: "PAGAMENTO POS EFFETTUATO IL 25/08/2026 MEDIANTE LA CARTA 1234 XXXX XXXX XX56 PRESSO REVOLUT" }] },
      { accountId: REVOLUT, institution: "Revolut", transactions: [{ amount: "50.00", direction: "credit", description: "Top-Up by *5678", bookingDate: "2026-08-27" }] },
    ]);
    const range = { dateFrom: "2026-08-01", dateTo: "2026-08-25" };
    const flow = await callTool("finance_get_cash_flow", { ...range, groupBy: "none" });
    expect(flow.structuredContent).toMatchObject({
      totalsByCurrency: { EUR: { spending: "0.00", transfersBetweenOwnAccounts: { out: "50.00", in: "0.00" } } },
    });
    // The credit on the 27th made it a transfer, but is not itself in the range.
    const transfers = await callTool("finance_search_transactions", { ...range, category: "transfers" });
    expect(transfers.structuredContent.transactions?.map(({ accountId, kind, category, otherSide }) => [accountId, kind, category, otherSide]))
      .toEqual([[INTESA, "internal_transfer", "transfers", { accountId: REVOLUT, date: "2026-08-27", amount: "50.00", currency: "EUR" }]]);
    // The app's copy links the two records.
    const snapshot = await (await fetchAuthenticated(new Request("https://finance.test/api/v1/snapshot"))).json() as {
      transactions: Array<{ id: string; accountId: string; transferWith?: string }>;
    };
    const [revolut, intesa] = snapshot.transactions;
    expect([revolut?.accountId, intesa?.accountId]).toEqual([REVOLUT, INTESA]);
    expect(revolut?.transferWith).toBe(intesa?.id);
    expect(intesa?.transferWith).toBe(revolut?.id);
  });

  it("labels a transfer the same when one account is asked for, or a range far from the other leg", async () => {
    onToday();
    await seed([
      { accountId: INTESA, transactions: [{ amount: "50.00", bookingDate: "2026-08-25", description: "PAGAMENTO POS EFFETTUATO IL 25/08/2026 MEDIANTE LA CARTA 1234 XXXX XXXX XX56 PRESSO REVOLUT" }] },
      { accountId: REVOLUT, institution: "Revolut", transactions: [{ amount: "50.00", direction: "credit", description: "Top-Up by *5678", bookingDate: "2026-08-27" }] },
    ]);
    // Only Intesa asked for: the Revolut leg still makes the debit a transfer, not spending.
    const flow = await callTool("finance_get_cash_flow", { dateFrom: "2026-08-01", dateTo: "2026-08-30", groupBy: "none", accountId: INTESA });
    expect(flow.structuredContent).toMatchObject({
      totalsByCurrency: { EUR: { spending: "0.00", transfersBetweenOwnAccounts: { out: "50.00", in: "0.00" } } },
    });
    const received = await callTool("finance_search_transactions", { dateFrom: "2026-08-26", dateTo: "2026-08-30", category: "transfers", accountId: REVOLUT });
    expect(received.structuredContent.transactions?.map(({ accountId }) => accountId)).toEqual([REVOLUT]);
  });

  it("judges review findings against the baseline months, not the days read around them", async () => {
    onToday();
    await seed([{ accountId: INTESA, coverageFrom: "2026-05-01", transactions: [
      { amount: "3.00", bookingDate: "2026-07-02", counterparty: "Bar Alta Porta" },
      // Paid before the one-month baseline starts, so the August payment is still a first one.
      { amount: "30.00", bookingDate: "2026-06-27", counterparty: "Palestra Nuova" },
      { amount: "30.00", bookingDate: "2026-08-10", counterparty: "Palestra Nuova" },
    ] }]);
    const { structuredContent } = await callTool("finance_review_activity", { dateFrom: "2026-08-01", dateTo: "2026-08-30", baselineMonths: 1 });
    expect(structuredContent).toMatchObject({
      baseline: { dateFrom: "2026-07-01", dateTo: "2026-07-31" },
      findings: expect.arrayContaining([expect.objectContaining({ type: "new_payee", payeeKey: "palestra nuova" })]),
    });
  });

  it("finds a yearly payment renewed in the last days of the window", async () => {
    onToday();
    await seed([{ accountId: INTESA, coverageFrom: "2025-08-01", transactions: [
      { amount: "49.00", bookingDate: "2025-08-28", counterparty: "Dominio Annuale" },
      { amount: "49.00", bookingDate: "2026-08-28", counterparty: "Dominio Annuale" },
    ] }]);
    const found = { recurring: [{ payee: "Dominio Annuale", cadence: "yearly", occurrences: 2 }], complete: true };
    expect((await callTool("finance_list_recurring", {})).structuredContent).toMatchObject(found);
    // Twelve months asked are read a little early, so the payment a year and two days ago is seen.
    expect((await callTool("finance_list_recurring", { lookbackMonths: 12 })).structuredContent).toMatchObject(found);
  });

  it("searches only money that moved, and says what it could not search", async () => {
    onToday();
    await seed([
      { accountId: INTESA, coverageFrom: "2026-08-10", transactions: [
        { bookingDate: "2026-08-12", description: "Corner Shop", reference: "booked" },
        { status: "pending", bookingDate: "2026-08-13", description: "Corner Shop", reference: "pending" },
        { status: "cancelled", bookingDate: "2026-08-14", description: "Corner Shop", reference: "cancelled" },
        { status: "other", bookingDate: "2026-08-15", description: "Corner Shop", reference: "other" },
        { description: "Corner Shop", reference: "undated" },
      ] },
      { accountId: REVOLUT, institution: "Revolut", unsynced: true },
    ]);
    const search = { dateFrom: "2026-08-01", dateTo: "2026-08-30", query: "corner shop" };
    const all = await callTool("finance_search_transactions", search);
    // A page names a status only when it is not booked.
    expect(all.structuredContent.transactions?.map((row) => "status" in row ? row.status : "booked")).toEqual(["pending", "booked"]);
    expect(all.structuredContent).toMatchObject({
      complete: false,
      incompleteReasons: ["history_unavailable", "not_synced", "missing_dates", "unknown_status"],
      lateAccounts: [{ accountId: INTESA, storedFrom: "2026-08-10" }],
      accountErrors: [{ institution: "Revolut", code: "not_synced" }],
    });
    const pending = await callTool("finance_search_transactions", { ...search, status: "pending" });
    expect(pending.structuredContent.transactions?.map(({ status }) => status)).toEqual(["pending"]);
    // Statuses search leaves out are refused, not answered with nothing.
    const cancelled = await callTool("finance_search_transactions", { ...search, status: "cancelled" });
    expect(cancelled).toMatchObject({ isError: true });
  });

  it("keeps cursors short whatever the filters hold, and refuses one after a sync", async () => {
    onToday();
    const words = "caffè ".repeat(16).trim();
    await seed([{ accountId: INTESA, transactions: ["10", "11", "12"].map((day) => ({ bookingDate: `2026-08-${day}`, description: words })) }]);
    const search = { dateFrom: "2026-08-01", dateTo: "2026-08-30", query: words, limit: 1 };
    const first = await callTool("finance_search_transactions", search);
    expect(first.structuredContent.nextCursor?.length).toBeLessThan(200);
    const second = await callTool("finance_search_transactions", { ...search, cursor: first.structuredContent.nextCursor });
    expect(second.structuredContent.transactions).toHaveLength(1);

    // A later sync of the same account moves the data under the cursor.
    await openStore()
      .save(seededStorageId(INTESA), { dateFrom: "2026-08-01", dateTo: TODAY }, [], { complete: true, now: SYNCED_AT + 60_000 });
    const stale = await callTool("finance_search_transactions", { ...search, cursor: second.structuredContent.nextCursor });
    expect(stale).toMatchObject({ isError: true });
    expect(stale.content[0]?.text).toContain("changed since the previous page");
  });

  it("logs each MCP request and each tool call with its arguments and outcome", async () => {
    onToday();
    await seed([{ accountId: INTESA, coverageFrom: "2026-08-10", transactions: [{ transactionDate: "2026-08-20", description: "Corner Shop" }] }]);
    const log = vi.spyOn(console, "log");
    await callTool("finance_search_transactions", { dateFrom: "2026-08-01", dateTo: "2026-08-30", query: "corner shop", limit: 5 });
    await callTool("finance_list_transactions", { accountId: "unknown-account", dateFrom: "2026-08-01", dateTo: "2026-08-30" });
    await callTool("finance_get_cash_flow", { dateFrom: "2026-09-01", dateTo: "2026-09-30" });
    const lines = log.mock.calls.map(([line]) => String(line)).filter((line) => line.includes("\"MCP ")).map((line) => JSON.parse(line));
    const tools = lines.filter(({ message }) => message === "MCP tool call");
    const requests = lines.filter(({ message }) => message === "MCP request");
    expect(tools[0]).toMatchObject({
      tool: "finance_search_transactions", ok: true, complete: false, counts: { transactions: 1 }, chars: expect.any(Number),
      args: { query: "corner shop", limit: 5, rangeDays: 30, fromDaysAgo: 29 },
    });
    expect(tools[1]).toMatchObject({ tool: "finance_list_transactions", ok: false, code: "unknown_account", args: { accountId: "unknown-account" } });
    expect(requests.map(({ method, name, status }) => [method, name, status])).toEqual([
      ["tools/call", "finance_search_transactions", 200],
      ["tools/call", "finance_list_transactions", 200],
      ["tools/call", "finance_get_cash_flow", 200],
    ]);
    // A call turned away before the tool runs (a future date) is logged with its reason.
    expect(requests[2]?.error).toContain("dateFrom must not be in the future");
    expect(tools).toHaveLength(2);
  });

  it("pages one account's transactions newest first, with cursors bound to their filters", async () => {
    onToday();
    await seed([{ accountId: INTESA, coverageFrom: "2026-08-05", transactions: [
      ...Array.from({ length: 5 }, (_, index) => ({ transactionDate: `2026-08-1${index}`, reference: `r${index}` })),
      { status: "pending" as const, transactionDate: "2026-08-20", reference: "pending" },
    ] }]);
    const range = { accountId: INTESA, dateFrom: "2026-08-01", dateTo: "2026-08-30", status: "booked" };
    const first = await callTool("finance_list_transactions", { ...range, limit: 3 });
    expect(first.structuredContent.transactions?.map(({ transactionDate }) => transactionDate)).toEqual(["2026-08-14", "2026-08-13", "2026-08-12"]);
    const second = await callTool("finance_list_transactions", { ...range, limit: 3, cursor: first.structuredContent.nextCursor });
    expect(second.structuredContent).toMatchObject({ transactions: [{ transactionDate: "2026-08-11" }, { transactionDate: "2026-08-10" }], historyUnavailable: true });
    expect(second.structuredContent.nextCursor).toBeUndefined();

    const mismatch = await callTool("finance_list_transactions", { ...range, status: "pending", cursor: first.structuredContent.nextCursor });
    expect(mismatch.content[0]?.text).toContain("does not match the current filters");
    const malformed = await callTool("finance_list_transactions", { ...range, cursor: "invalid-cursor" });
    expect(malformed.content[0]?.text).toContain("Invalid transaction cursor");
    const unknown = await callTool("finance_list_transactions", { ...range, accountId: "unknown-account" });
    expect(unknown).toMatchObject({ isError: true });
    expect(unknown.content[0]?.text).toContain("Unknown or inactive account ID");
  });
});

describe("bank providers", () => {
  const EU = { ENABLE_BANKING_APPLICATION_ID: "00000000-0000-4000-8000-000000000000" };
  const UK = {
    TRUELAYER_CLIENT_ID: "personalfinance-abc123",
    TRUELAYER_CLIENT_SECRET: "test-client-secret",
    TOKEN_ENCRYPTION_KEY: btoa(String.fromCharCode(...new Uint8Array(32).fill(5))),
  };
  // Only the store and the providers named; the test env's own provider secrets are left out.
  const withProviders = (vars: Record<string, string>) => {
    const { ENABLE_BANKING_APPLICATION_ID: _id, ENABLE_BANKING_PRIVATE_KEY_PEM: _pem, ...rest } = env as WorkerEnv;
    return { ...rest, ...(vars.ENABLE_BANKING_APPLICATION_ID === undefined ? {} : { ENABLE_BANKING_PRIVATE_KEY_PEM: _pem }), ...vars } as WorkerEnv;
  };

  it.each([
    { label: "EU only", vars: EU, sections: ["EU banks (Enable Banking)"] },
    { label: "UK only", vars: UK, sections: ["UK banks (TrueLayer)"] },
    { label: "both", vars: { ...EU, ...UK }, sections: ["EU banks (Enable Banking)", "UK banks (TrueLayer)"] },
  ])("shows a setup section per configured provider: $label", async ({ vars, sections }) => {
    const page = await (await fetchAuthenticated(new Request("https://localhost/setup?country="), withProviders(vars))).text();
    for (const section of ["EU banks (Enable Banking)", "UK banks (TrueLayer)"]) {
      expect(page.includes(section)).toBe(sections.includes(section));
    }
  });

  it("explains setup when no provider is configured", async () => {
    const page = await fetchAuthenticated(new Request("https://localhost/setup"), withProviders({}));
    expect(page.status).toBe(200);
    expect(await page.text()).toContain("No bank-data provider is configured");
  });

  it("refuses to set up with a partly configured provider, while the tools keep answering", async () => {
    const partial = withProviders({ ...EU, TRUELAYER_CLIENT_ID: "abc" });
    expect((await fetchAuthenticated(new Request("https://localhost/setup"), partial)).status).toBe(503);
    const tools = await fetchAuthenticated(mcpRequest(1, "tools/list", {}), partial);
    expect(tools.status).toBe(200);
  });
});
