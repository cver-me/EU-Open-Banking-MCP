import { createExecutionContext, env } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Transaction } from "../src/finance";
import worker from "../src/index";
import { TransactionStore } from "../src/store/transaction-store";

// The app makes its lists from the snapshot (GET /snapshot) instead of asking the Worker. This
// writes a snapshot and what finance_list_transactions and finance_search_transactions answer
// for a set of lists to ios/Checks/history-parity.json; ios/Checks/history-parity.sh runs the
// app's own list code over that file and expects the same rows and the same footer. After a
// change to either, `npx vitest run -u test/history-parity.test.ts` rewrites the file.

const TODAY = "2026-08-30";
const SYNCED_AT = Date.parse("2026-08-30T06:20:00.000Z");
const INTESA = "11111111-1111-4111-8111-111111111111";
const REVOLUT = "22222222-2222-4222-8222-222222222222";
const STARLING = "33333333-3333-4333-8333-333333333333";

afterEach(() => {
  vi.useRealTimers();
});

function api(path: string, init: RequestInit = {}): Promise<Response> {
  const context = createExecutionContext();
  Object.defineProperty(context, "access", { value: { aud: "local-test-access" } });
  return worker.fetch(new Request(`https://finance.test/api/v1${path}`, init) as Parameters<typeof worker.fetch>[0], env as Env, context);
}

async function get(path: string, query: Record<string, string | undefined>): Promise<Record<string, unknown>> {
  const params = new URLSearchParams(Object.entries(query).filter((entry): entry is [string, string] => entry[1] !== undefined));
  const response = await api(`${path}?${params}`);
  expect(response.status, await response.clone().text()).toBe(200);
  return await response.json() as Record<string, unknown>;
}

/** Each record's description names it, so the lists compare by name. */
function record(description: string, fields: Partial<Transaction>): Transaction {
  return { accountId: INTESA, amount: "10.00", currency: "EUR", direction: "debit", status: "booked", description, ...fields };
}

async function seed(): Promise<void> {
  const store = new TransactionStore(env.FINANCE_DB as unknown as D1Database, env.STORE_ENCRYPTION_KEY as string);
  await store.save("parity-intesa", { dateFrom: "2026-01-01", dateTo: TODAY }, [
    record("esselunga", { transactionDate: "2026-08-03", counterparty: "Esselunga" }),
    // Dated by its value date, the earlier one.
    record("esselunga spa", { bookingDate: "2026-08-20", valueDate: "2026-08-18", counterparty: "ESSELUNGA SPA", amount: "11.00" }),
    record("cancelled", { transactionDate: "2026-08-04", counterparty: "Esselunga", status: "cancelled", amount: "3.00" }),
    // No date at all: every list of the account shows it, and a search of it is incomplete.
    record("undated", { counterparty: "Coop", amount: "4.00" }),
    record("unknown status", { transactionDate: "2026-08-10", counterparty: "Coop", status: "other", amount: "5.00" }),
    // Paid in July, booked in August: an August list shows it, an August search doesn't.
    record("late booking", { transactionDate: "2026-07-31", bookingDate: "2026-08-02", counterparty: "Coop", amount: "6.00" }),
    record("february", { transactionDate: "2026-02-10", counterparty: "Esselunga", amount: "9.00" }),
    // A card top-up of the Revolut account: one move, its other side there.
    record("PAGAMENTO POS MEDIANTE LA CARTA 1234 XXXX XXXX XX56 PRESSO REVOLUT", { transactionDate: "2026-08-12", amount: "50.00" }),
    // Undecided income: uncategorised, as undecided spending is, but in the income list.
    record("salary", { transactionDate: "2026-08-27", direction: "credit", counterparty: "Acme Payroll", amount: "2000.00" }),
  ], { complete: true, now: SYNCED_AT });
  // Stored from June only: earlier days are unknown for this account, not for Intesa.
  await store.save("parity-revolut", { dateFrom: "2026-06-01", dateTo: TODAY }, [
    record("trainline", { accountId: REVOLUT, transactionDate: "2026-07-05", counterparty: "Trainline", amount: "30.00" }),
    record("pending", { accountId: REVOLUT, transactionDate: "2026-08-25", counterparty: "Esselunga", status: "pending", amount: "7.00" }),
    record("Top-Up by *1234", { accountId: REVOLUT, transactionDate: "2026-08-12", direction: "credit", amount: "50.00" }),
  ], { complete: true, now: SYNCED_AT });
  // The owner's note, which search matches as it matches the bank's text.
  const [trainline] = (await store.read("parity-revolut", { dateFrom: "2026-01-01", dateTo: TODAY }))
    .filter(({ transaction }) => transaction.description === "trainline");
  await store.saveAnnotation("parity-revolut", trainline!.rowKey, { note: "Work trip to Bologna" }, SYNCED_AT);
  const account = (accountId: string, institution: string) =>
    ({ accountId, institution, country: "IT", currency: "EUR", cashAccountType: "current" as const });
  await store.saveDirectory({
    accounts: [
      { provider: "enable_banking", storageId: "parity-intesa", account: account(INTESA, "Intesa Sanpaolo") },
      { provider: "enable_banking", storageId: "parity-revolut", account: account(REVOLUT, "Revolut") },
      // Never synced: lists of every account say so; lists of one other account don't.
      { provider: "enable_banking", storageId: "parity-starling", account: account(STARLING, "Starling") },
    ],
    connections: [{ provider: "enable_banking", institution: "Intesa Sanpaolo", country: "IT", state: "active" }],
    savedAt: SYNCED_AT,
  });
  // A name merged by the owner, and one merged long ago whose records are no longer stored.
  await store.saveSamePayees([
    { payeeKey: "esselunga spa", payee: "ESSELUNGA SPA", sameAsKey: "esselunga", sameAs: "Esselunga", same: true, source: "you", decidedAt: SYNCED_AT },
    { payeeKey: "esselunga milano", payee: "ESSELUNGA MILANO", sameAsKey: "esselunga", sameAs: "Esselunga", same: true, source: "you", decidedAt: SYNCED_AT },
  ]);
}

type Query =
  | { kind: "recent"; accountId?: string; status?: string }
  | { kind: "search"; query?: string; payeeKey?: string; category?: string; categoryList?: "out" | "in"; accountId?: string };

const AUGUST = { from: "2026-08-01", to: "2026-08-30" };
const THIS_YEAR = { from: "2026-01-01", to: "2026-08-30" };

const CASES: Array<{ name: string; query: Query; span: { from: string; to: string } }> = [
  { name: "every account in August", query: { kind: "recent" }, span: AUGUST },
  { name: "Intesa's booked records in August", query: { kind: "recent", accountId: INTESA, status: "booked" }, span: AUGUST },
  { name: "Intesa this year", query: { kind: "recent", accountId: INTESA }, span: THIS_YEAR },
  { name: "Revolut this year, before it is stored", query: { kind: "recent", accountId: REVOLUT }, span: THIS_YEAR },
  { name: "Esselunga in August", query: { kind: "search", payeeKey: "esselunga" }, span: AUGUST },
  { name: "a merged name no record carries", query: { kind: "search", payeeKey: "esselunga milano" }, span: THIS_YEAR },
  { name: "Intesa's uncategorised in August", query: { kind: "search", category: "uncategorised", accountId: INTESA }, span: AUGUST },
  { name: "Revolut's uncategorised in August", query: { kind: "search", category: "uncategorised", accountId: REVOLUT }, span: AUGUST },
  { name: "uncategorised spending in August", query: { kind: "search", category: "uncategorised", categoryList: "out" }, span: AUGUST },
  { name: "uncategorised income in August", query: { kind: "search", category: "uncategorised", categoryList: "in" }, span: AUGUST },
  { name: "text this year", query: { kind: "search", query: "train" }, span: THIS_YEAR },
  { name: "the owner's note", query: { kind: "search", query: "bologna" }, span: THIS_YEAR },
];

describe("the app's lists", () => {
  it("pick what the Worker's list and search pick", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(`${TODAY}T12:00:00.000Z`));
    await seed();
    const snapshot = await (await api("/snapshot")).json();
    // Rows by the snapshot's description (pages leave out one that repeats the payee), as the app names them.
    const descriptions = new Map(((snapshot as { transactions: Array<{ id: string; description?: string }> }).transactions).map(({ id, description }) => [id, description]));
    const named = (rows: Array<{ id: string }>) => rows.map(({ id }) => descriptions.get(id));
    const cases = [];
    for (const { name, query, span } of CASES) {
      const range = { dateFrom: span.from, dateTo: span.to, limit: "100" };
      if (query.kind === "recent") {
        const answer = await get("/transactions", { ...range, accountId: query.accountId, status: query.status });
        cases.push({ name, query, span, expected: {
          rows: named(answer.transactions as Array<{ id: string }>),
          // A list's footer: what its coverage says, as search names it.
          incompleteReasons: [
            ...(answer.historyUnavailable === true ? ["history_unavailable"] : []),
            ...(answer.accountErrors === undefined ? [] : ["not_synced"]),
          ],
        } });
      } else {
        const answer = await get("/transactions/search", {
          ...range, query: query.query, payeeKey: query.payeeKey, category: query.category, categoryList: query.categoryList, accountId: query.accountId,
        });
        cases.push({ name, query, span, expected: {
          rows: named(answer.transactions as Array<{ id: string }>),
          incompleteReasons: answer.incompleteReasons,
          // The app shows one date: the latest any late account is stored from (they come oldest first).
          ...(answer.lateAccounts === undefined ? {} : { dataStartsOn: (answer.lateAccounts as Array<{ storedFrom: string }>).at(-1)!.storedFrom }),
        } });
      }
    }
    // The cases this file is about, so a change that loses one fails here too.
    const rows = Object.fromEntries(cases.map(({ name, expected }) => [name, expected]));
    expect(rows["every account in August"]?.rows).toContain("undated");
    expect(rows["every account in August"]?.rows).toContain("late booking");
    expect(rows["Esselunga in August"]?.rows).toEqual(["pending", "esselunga spa", "esselunga"]);
    expect(rows["a merged name no record carries"]?.rows).toEqual(["pending", "esselunga spa", "esselunga", "february"]);
    expect(rows["Intesa's uncategorised in August"]?.incompleteReasons).toEqual(["missing_dates", "unknown_status"]);
    expect(rows["Revolut's uncategorised in August"]?.incompleteReasons).toEqual([]);
    // One category name in both lists: the list keeps them apart.
    expect(rows["uncategorised income in August"]?.rows).toEqual(["salary"]);
    expect(rows["uncategorised spending in August"]?.rows).not.toContain("salary");
    expect(rows["uncategorised spending in August"]?.rows).toContain("esselunga");
    expect(rows["Revolut this year, before it is stored"]?.incompleteReasons).toEqual(["history_unavailable"]);
    await expect(`${JSON.stringify({ snapshot, cases }, null, 2)}\n`).toMatchFileSnapshot("../../ios/Checks/history-parity.json");
  });
});
