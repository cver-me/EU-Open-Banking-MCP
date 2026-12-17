// Drives the Worker as a client would: through Access (simulated) and the MCP endpoint, with
// the store seeded the way a sync leaves it. Shared by the Worker tests and the answer-size report.
import { createExecutionContext, env } from "cloudflare:test";
import { expect, vi } from "vitest";
import type { AccountSummary, Balance, Transaction } from "../../src/finance";
import worker from "../../src/index";
import { TransactionStore } from "../../src/store/transaction-store";

export const MCP_PROTOCOL_VERSION = "2026-07-28";
export const TODAY = "2026-08-30";
export const SYNCED_AT = Date.parse("2026-08-30T06:20:00.000Z");

export type WorkerEnv = Env & Record<string, unknown>;

/**
 * Characters of the tool list a model reads (about 4 per token). 26,000 since
 * finance_show_spending (about 1,600): the chart is a page MCP Apps hosts show, so it
 * needs a tool of its own rather than an action of another. 27,000 since the owner's notes
 * (finance_set_transaction_note and finance_list_notes, about 1,000 together): a note is
 * written whenever the owner asks, so it is a tool rather than a finance_setup action.
 * 24,000 since tools/list leaves out the $schema URL (src/mcp/lean-schema.ts) and zod's date
 * pattern (isoDateSchema), which took the list from about 26,800 to 23,000 with no wording changed.
 */
export const TOOL_LIST_BUDGET = 24_000;
/** Characters of one tool's description. */
export const DESCRIPTION_LIMIT = 1_500;

/** Today is TODAY for date checks; timers stay real, since D1 calls wait on them. */
export function onToday(): void {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(`${TODAY}T12:00:00.000Z`));
}

function authenticated(): ExecutionContext {
  const context = createExecutionContext();
  Object.defineProperty(context, "access", { value: { aud: "local-test-access" } });
  return context;
}

export function fetchAuthenticated(request: Request, workerEnv: WorkerEnv = env as WorkerEnv): Promise<Response> {
  return worker.fetch(request as Parameters<typeof worker.fetch>[0], workerEnv as Env, authenticated());
}

export function mcpRequest(id: number, method: string, params: Record<string, unknown>, name?: string, clientCapabilities: Record<string, unknown> = {}): Request {
  const headers = new Headers({
    Accept: "application/json",
    "Content-Type": "application/json",
    Host: "localhost",
    "MCP-Protocol-Version": MCP_PROTOCOL_VERSION,
    "Mcp-Method": method,
  });
  if (name !== undefined) headers.set("Mcp-Name", name);
  return new Request("https://localhost/mcp", {
    method: "POST",
    headers,
    body: JSON.stringify({
      jsonrpc: "2.0",
      id,
      method,
      params: {
        ...params,
        _meta: {
          "io.modelcontextprotocol/protocolVersion": MCP_PROTOCOL_VERSION,
          "io.modelcontextprotocol/clientInfo": { name: "personal-finance-eu-mcp-test", version: "1.0.0" },
          "io.modelcontextprotocol/clientCapabilities": clientCapabilities,
        },
      },
    }),
  });
}

export interface ToolResult {
  isError?: boolean;
  content: Array<{ type: string; text: string }>;
  structuredContent: Record<string, unknown> & {
    transactions?: Array<Record<string, unknown>>;
    nextCursor?: string;
    complete?: boolean;
  };
}

export async function callTool(name: string, args: Record<string, unknown> = {}): Promise<ToolResult> {
  const response = await fetchAuthenticated(mcpRequest(1, "tools/call", { name, arguments: args }, name));
  expect(response.status).toBe(200);
  return ((await response.json()) as { result: ToolResult }).result;
}

/** The tool list as a client reads it. */
export interface ListedTool {
  name: string;
  title?: string;
  description?: string;
  inputSchema: Record<string, unknown>;
}

/** What the model reads of one tool: clients do not pass output schemas on. */
export function toolSize({ name, title, description, inputSchema }: { name: string; title?: string | undefined; description?: string | undefined; inputSchema?: unknown }): number {
  return JSON.stringify({ name, title, description, inputSchema }).length;
}

export async function listTools(): Promise<ListedTool[]> {
  const response = await fetchAuthenticated(mcpRequest(1, "tools/list", {}));
  return ((await response.json()) as { result: { tools: ListedTool[] } }).result.tools;
}

/** The server's instructions, as clients put them before the conversation. */
export async function serverInstructions(): Promise<string> {
  const response = await fetchAuthenticated(mcpRequest(1, "server/discover", {}));
  return ((await response.json()) as { result: { instructions?: string } }).result.instructions ?? "";
}

export function openStore(): TransactionStore {
  return new TransactionStore(env.FINANCE_DB as unknown as D1Database, env.STORE_ENCRYPTION_KEY as string);
}

export interface SeededAccount {
  accountId: string;
  institution?: string;
  country?: string;
  currency?: string;
  cashAccountType?: AccountSummary["cashAccountType"];
  /** The account holder's name, as the bank reports it. */
  name?: string;
  product?: string;
  /** When the stored history starts; absent with unsynced. */
  coverageFrom?: string;
  unsynced?: boolean;
  transactions?: Array<Partial<Transaction>>;
  balances?: Array<Partial<Balance>>;
}

let seedRun = 0;

/** Where the latest seed filed an account's history. */
export function seededStorageId(accountId: string): string {
  return `run${seedRun}-${accountId}`;
}

/** Leaves the store as a sync of `accounts` on `today` would have. */
export async function seed(accounts: SeededAccount[], { today = TODAY, syncedAt = SYNCED_AT } = {}): Promise<void> {
  const store = openStore();
  seedRun += 1;
  const seeded = accounts.map((account) => ({ account, summary: {
    accountId: account.accountId,
    institution: account.institution ?? "Intesa Sanpaolo",
    country: account.country ?? "IT",
    currency: account.currency ?? "EUR",
    cashAccountType: account.cashAccountType ?? "current",
    ...(account.name === undefined ? {} : { name: account.name }),
    ...(account.product === undefined ? {} : { product: account.product }),
  } satisfies AccountSummary }));
  for (const { account, summary: { institution, country, currency } } of seeded) {
    if (account.unsynced === true) continue;
    const storageId = seededStorageId(account.accountId);
    const transactions = (account.transactions ?? []).map((fields): Transaction => ({
      accountId: account.accountId, amount: "1.00", currency, direction: "debit", status: "booked", ...fields,
    }));
    await store.save(storageId, { dateFrom: account.coverageFrom ?? "2026-01-01", dateTo: today }, transactions, { complete: true, now: syncedAt });
    if (account.balances !== undefined) {
      await store.saveBalances(today, [{ storageId, balances: account.balances.map((fields): Balance => ({
        accountId: account.accountId, institution, country, currency, amount: "0.00", balanceType: "closing_booked", ...fields,
      })) }], syncedAt);
    }
  }
  const banks = new Map(seeded.map(({ summary }) => [summary.institution, summary.country]));
  await store.saveDirectory({
    accounts: seeded.map(({ account, summary }) => ({ provider: "enable_banking", storageId: seededStorageId(account.accountId), account: summary })),
    connections: [...banks].map(([institution, country]) => ({ provider: "enable_banking", institution, country, state: "active" as const })),
    savedAt: syncedAt,
  });
}
