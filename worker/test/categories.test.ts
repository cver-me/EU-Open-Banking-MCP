import { env } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";
import {
  CATEGORY_VERSION,
  INCOME_CATEGORY_VERSION,
  mergedDecisions,
  NO_DECISIONS,
  saysNotOwnMoney,
  payeeContexts,
  payeesDue,
  searchable,
  type ModelCategory,
  type OwnerCategory,
  type CategoryDecisions,
  type IncomeDecision,
  type PayeeCategory,
  type PayeeContext,
  type IncomeCategory,
  type SpendingCategory,
} from "../src/analysis/categories";
import { analyzeTransactions } from "../src/analysis/classify";
import { addDays } from "../src/lib/dates";
import { payeeOf } from "../src/analysis/payee";
import { SamePayees, type OwnerSamePayee } from "../src/analysis/same-payees";
import type { AccountSummary, Transaction } from "../src/finance";
import { categorisePayees, decisionModel, MAX_CALLS_PER_RUN, type DecisionModel } from "../src/store/categorise";
import { storedData } from "../src/store/stored-reads";
import { TransactionStore } from "../src/store/transaction-store";
import { merchantNamesCut } from "./decision-model-fakes";

const KEY = "AQIDBAUGBwgJCgsMDQ4PEBESExQVFhcYGRobHB0eHyA=";
const store = () => new TransactionStore(env.FINANCE_DB as unknown as D1Database, KEY);

const accounts: AccountSummary[] = [
  { accountId: "eu", institution: "Revolut", country: "IT", currency: "EUR", cashAccountType: "current", name: "Jane Example" },
];
const spend = (counterparty: string, amount: string, date: string, extra: Partial<Transaction> = {}): Transaction =>
  ({ accountId: "eu", amount, currency: "EUR", direction: "debit", status: "booked", transactionDate: date, counterparty, ...extra });
const decision = (payeeKey: string, category: SpendingCategory, extra: Partial<ModelCategory> = {}): ModelCategory =>
  ({ payeeKey, category, source: "model", confidence: 0.9, probabilities: {}, version: CATEGORY_VERSION, basedOnTransactions: 1, decidedAt: 1, ...extra });
const owner = (payeeKey: string, category: SpendingCategory): OwnerCategory => ({ payeeKey, category, source: "you", decidedAt: 1 });
const incomeDecision = (payeeKey: string, category: IncomeCategory, extra: Partial<ModelCategory<IncomeCategory>> = {}): ModelCategory<IncomeCategory> =>
  ({ payeeKey, category, source: "model", confidence: 0.9, probabilities: {}, version: INCOME_CATEGORY_VERSION, basedOnTransactions: 1, decidedAt: 1, ...extra });
const receive = (counterparty: string, amount: string, date: string, extra: Partial<Transaction> = {}): Transaction =>
  spend(counterparty, amount, date, { direction: "credit", ...extra });
/** Spending decisions, and optionally income ones, as the analysis takes them. */
const decisions = (spending: ReadonlyMap<string, PayeeCategory>, income: ReadonlyMap<string, IncomeDecision> = new Map()): CategoryDecisions =>
  ({ out: spending, in: income });

describe("categories in the analysis", () => {
  const transactions = [
    spend("Pret A Manger", "4.50", "2026-11-02"),
    spend("Shop Unsure", "20.00", "2026-11-03"),
    spend("MARIO", "800.00", "2026-11-04"),
    { ...spend("Pret A Manger", "4.50", "2026-11-05"), direction: "credit" as const },
    { ...spend("Client Ltd", "900.00", "2026-11-06"), direction: "credit" as const },
  ];

  it("labels every transaction and lets a confident transfers answer move spending to internal transfers", () => {
    const categories = new Map([
      ["pret a manger", decision("pret a manger", "eating_out")],
      ["shop unsure", decision("shop unsure", "shopping", { confidence: 0.3 })],
      ["mario", decision("mario", "transfers", { confidence: 0.8 })],
    ]);
    const { analyzed } = analyzeTransactions(transactions, accounts, decisions(categories));
    const view = analyzed.map(({ payee, kind, category, categorySource }) => ({ payee: payee.key, kind, category, categorySource }));
    expect(view).toEqual([
      { payee: "pret a manger", kind: "spending", category: "eating_out", categorySource: "model" },
      // Below the confidence threshold: kept for review, not applied.
      { payee: "shop unsure", kind: "spending", category: "uncategorised", categorySource: undefined },
      { payee: "mario", kind: "internal_transfer", category: "transfers", categorySource: "model" },
      // A refund takes its payee's category.
      { payee: "pret a manger", kind: "refund", category: "eating_out", categorySource: "model" },
      // Income with no income category decided yet.
      { payee: "client", kind: "income", category: "uncategorised", categorySource: undefined },
    ]);
    expect(analyzed[2]!.kindReason).toContain("category model");
  });

  it("never lets an unsure transfers answer change a kind, and always applies the owner's", () => {
    const unsure = analyzeTransactions(transactions, accounts, decisions(new Map([["mario", decision("mario", "transfers", { confidence: 0.2 })]])));
    expect(unsure.analyzed[2]).toMatchObject({ kind: "spending", category: "uncategorised" });
    const yours = analyzeTransactions(transactions, accounts, decisions(new Map([["mario", owner("mario", "transfers")]])));
    expect(yours.analyzed[2]).toMatchObject({ kind: "internal_transfer", category: "transfers", categorySource: "you" });
  });

  it("applies a category from 0.35 confidence, but a transfer only from 0.5", () => {
    const { analyzed } = analyzeTransactions(transactions, accounts, decisions(new Map([
      ["shop unsure", decision("shop unsure", "shopping", { confidence: 0.4 })],
      ["mario", decision("mario", "transfers", { confidence: 0.45 })],
    ])));
    expect(analyzed[1]).toMatchObject({ kind: "spending", category: "shopping", categorySource: "model" });
    expect(analyzed[2]).toMatchObject({ kind: "spending", category: "uncategorised" });
  });

  it("labels everything uncategorised spending when nothing is decided yet", () => {
    expect(analyzeTransactions(transactions, accounts).analyzed[0]).toMatchObject({ kind: "spending", category: "uncategorised" });
  });

  it("counts money back from a payee the owner put in transfers as an internal transfer, but not from one the model did", () => {
    const pot = [spend("Pot Savings", "100.00", "2026-11-01"), { ...spend("Pot Savings", "40.00", "2026-11-03"), direction: "credit" as const }];
    const yours = analyzeTransactions(pot, accounts, decisions(new Map([["pot savings", owner("pot savings", "transfers")]]))).analyzed;
    expect(yours.map(({ kind, category, categoryList }) => ({ kind, category, categoryList }))).toEqual([
      { kind: "internal_transfer", category: "transfers", categoryList: "out" },
      // The owner's transfers says the payee is one of their accounts, whichever way the money goes.
      { kind: "internal_transfer", category: "transfers", categoryList: "out" },
    ]);
    expect(yours[1]!.kindReason).toContain("money moved from one of your own accounts");
    // The model's answers never cross lists: money in waits for the payee's income category.
    const model = analyzeTransactions(pot, accounts, decisions(new Map([["pot savings", decision("pot savings", "transfers", { confidence: 0.8 })]]))).analyzed;
    expect(model.map(({ kind, category, categoryList }) => ({ kind, category, categoryList }))).toEqual([
      { kind: "internal_transfer", category: "transfers", categoryList: "out" },
      { kind: "income", category: "uncategorised", categoryList: "in" },
    ]);
  });

  it("keeps a payee moved to transfers by its category in what the model is asked about", () => {
    const { analyzed } = analyzeTransactions(transactions, accounts, decisions(new Map([["mario", decision("mario", "transfers")]])));
    expect(analyzed[2]).toMatchObject({ kind: "internal_transfer", ruleKind: "spending" });
    expect(payeeContexts("out", analyzed, accounts, NO_DECISIONS).has("mario")).toBe(true);
  });
});

describe("what the model is asked about", () => {
  it("builds one context per spending payee, without card numbers or account identifiers", () => {
    const { analyzed } = analyzeTransactions([
      spend("Eet- en Koffiehuis", "27.00", "2026-11-29", {
        description: "PAGAMENTO POS MEDIANTE LA CARTA 4321 XXXX XXXX XX87 PRESSO Eet- en Koffiehuis AMSTERDAM 123456789012",
        bankTransactionCode: "CARD_PAYMENT", originalAmount: "23.00", originalCurrency: "GBP",
      }),
      spend("Eet- en Koffiehuis", "31.00", "2026-11-30"),
      { ...spend("Salary Co", "2000.00", "2026-11-01"), direction: "credit" },
    ], accounts);
    const contexts = payeeContexts("out", analyzed, accounts, NO_DECISIONS);
    expect([...contexts.keys()]).toEqual(["eet en koffiehuis"]);
    const context = contexts.get("eet en koffiehuis")!;
    expect(context).toMatchObject({
      payee: "Eet- en Koffiehuis", transactions: 2, direction: "out", bankCodes: ["CARD_PAYMENT"], originalCurrencies: ["GBP"],
      banks: ["Revolut (IT)"], accountHolders: ["Jane Example"], firstDate: "2026-11-29", lastDate: "2026-11-30",
    });
    expect(context.descriptions[0]).toContain("AMSTERDAM");
    expect(JSON.stringify(context)).not.toMatch(/4321|XXXX|123456789012|"eu"/);
  });

  it("asks again only for new payees, an older list, or twice the transactions, and never redoes the owner's", () => {
    const context = (transactions: number) => ({ transactions } as PayeeContext);
    const contexts = new Map([["new", context(1)], ["old list", context(3)], ["grown", context(4)], ["same", context(3)], ["owner", context(50)]]);
    const stored = new Map<string, PayeeCategory>([
      ["old list", decision("old list", "bills", { version: CATEGORY_VERSION - 1, basedOnTransactions: 3 })],
      ["grown", decision("grown", "bills", { basedOnTransactions: 2 })],
      ["same", decision("same", "bills", { basedOnTransactions: 2 })],
      ["owner", owner("owner", "bills")],
    ]);
    expect(payeesDue("out", contexts, decisions(stored), CATEGORY_VERSION)).toEqual(["grown", "old list", "new"]);
    // Nor a payee the owner put in transfers in the other list: no answer here could apply.
    const ownMoney = new Map<string, IncomeDecision>([["new", { payeeKey: "new", category: "transfers", source: "you", decidedAt: 1 }]]);
    expect(payeesDue("out", contexts, decisions(stored, ownMoney), CATEGORY_VERSION)).toEqual(["grown", "old list"]);
    // Any other category of the owner's there leaves this list to the model.
    const family = new Map<string, IncomeDecision>([["new", { payeeKey: "new", category: "family", source: "you", decidedAt: 1 }]]);
    expect(payeesDue("out", contexts, decisions(stored, family), CATEGORY_VERSION)).toEqual(["grown", "old list", "new"]);
  });

  it("never asks about payments with no payee name", () => {
    const day = "2026-11-02";
    const { analyzed } = analyzeTransactions([spend("", "5.00", day, { description: "***" }), spend("Shop", "3.00", day)], accounts);
    expect([...payeeContexts("out", analyzed, accounts, NO_DECISIONS).keys()]).toEqual(["shop"]);
  });

  it("allows a web search only for payees paid by card", () => {
    const context = (extra: Partial<PayeeContext>) =>
      ({ bankCodes: [], bankTypes: [], providerTypes: [], descriptions: [], ...extra }) as unknown as PayeeContext;
    expect(searchable(context({ bankCodes: ["CARD_PAYMENT"] }))).toBe(true);
    expect(searchable(context({ bankTypes: ["master card"], providerTypes: ["purchase"] }))).toBe(true);
    expect(searchable(context({ descriptions: ["PAGAM. TRAMITE POS LUNA SNC - Carta n.4321"] }))).toBe(true);
    expect(searchable(context({ bankCodes: ["TRANSFER"], descriptions: ["Dinner"] }))).toBe(false);
    expect(searchable(context({ descriptions: ["Luca Rossi"] }))).toBe(false);
  });
});

/** Workers AI through the gateway: each answer with its own log id, or a refusal status. */
function fakeModel(
  answer: (state: PayeeContext) => { choice: string; confidence: number } | Error | number,
  search: (query: string) => Array<{ title?: string; description?: string }> | number = () => [],
) {
  let logs = 0;
  const patchLog = vi.fn(async () => undefined);
  const run = vi.fn<DecisionModel["run"]>(async (_model, input) => {
    const { state, questions } = input as { state: PayeeContext; questions: Record<string, unknown> };
    // Merchant names: every name read as all business name, so they find no pair.
    if (!("category" in questions)) return Response.json({ answers: merchantNamesCut(questions) });
    const reply = answer(state);
    if (reply instanceof Error) throw reply;
    if (typeof reply === "number") return Response.json({ errors: [{ code: 2052 }], extra: { availableBalanceCents: 920 } }, { status: reply });
    const output = { answers: { category: { type: "choice", ...reply, probabilities: { [reply.choice]: reply.confidence, other: 0.05 } } } };
    return Response.json(output, { headers: { "cf-aig-log-id": `log-${(logs += 1)}` } });
  });
  const websearch = vi.fn<DecisionModel["websearch"]>(async ({ query }) => {
    const items = search(query);
    return typeof items === "number" ? new Response("refused", { status: items }) : Response.json({ items });
  });
  return { ai: { gatewayId: "test-gateway", run, gateway: vi.fn(() => ({ patchLog })), websearch } satisfies DecisionModel, run, patchLog, websearch };
}

describe("the decision model", () => {
  it("is none without the Workers AI binding", () => {
    expect(decisionModel(undefined, "test-gateway")).toBeUndefined();
  });

  it("passes every call to the binding as it is and carries the deployment's gateway", async () => {
    const answer = Response.json({});
    const patchLog = vi.fn(async () => undefined);
    const binding = {
      run: vi.fn<DecisionModel["run"]>(async () => answer),
      gateway: vi.fn<DecisionModel["gateway"]>(() => ({ patchLog })),
      websearch: vi.fn<DecisionModel["websearch"]>(async () => answer),
    };
    const model = decisionModel(binding, "test-gateway")!;
    expect(model.gatewayId).toBe("test-gateway");

    const options = { gateway: { id: "test-gateway" }, returnRawResponse: true } as const;
    expect(await model.run("clef-2", { question: 1 }, options)).toBe(answer);
    expect(binding.run).toHaveBeenCalledWith("clef-2", { question: 1 }, options);
    expect(model.gateway("test-gateway")).toEqual({ patchLog });
    expect(binding.gateway).toHaveBeenCalledWith("test-gateway");
    const search = { gatewayId: "test-gateway", query: "Example Shop" };
    expect(await model.websearch(search)).toBe(answer);
    expect(binding.websearch).toHaveBeenCalledWith(search);
  });
});

describe("deciding categories after a sync", () => {
  async function storeWith(payees: string[], extra: (payee: string) => Partial<Transaction> = () => ({})) {
    const opened = store();
    const today = new Date().toISOString().slice(0, 10);
    const storageId = `categories-${crypto.randomUUID()}`;
    await opened.save(storageId, { dateFrom: "2026-01-01", dateTo: today },
      payees.map((payee) => spend(payee, "3.00", today, extra(payee))), { complete: true, now: Date.now() });
    await opened.saveDirectory({ accounts: [{ provider: "enable_banking", storageId, account: accounts[0]! }], connections: [], savedAt: Date.now() });
    return opened;
  }

  it("asks Clef per payee through the gateway, stores its answer sealed, and does not ask again", async () => {
    const unique = crypto.randomUUID().slice(0, 8);
    const payees = [`Bakery ${unique}`, `Flaky ${unique}`, `Tollbooth ${unique}`];
    const opened = await storeWith(payees);
    const { ai, run } = fakeModel((state) => {
      if (state.payee.startsWith("Flaky")) return new Error("model busy");
      if (state.payee.startsWith("Tollbooth")) return { choice: "transport", confidence: 0.2 };
      return { choice: "groceries", confidence: 0.7 };
    });
    const first = await categorisePayees(opened, ai);
    expect(first).toMatchObject({ due: 3, decided: 2, failed: 1, skipped: 0, uncertain: 1, unlogged: 0 });
    expect(run).toHaveBeenCalledTimes(3);
    for (const [model, , options] of run.mock.calls) {
      expect(model).toBe("@cf/cloudflare/clef-2");
      expect(options).toMatchObject({ gateway: { id: "test-gateway", metadata: { version: CATEGORY_VERSION } }, returnRawResponse: true });
    }

    const stored = await opened.payeeCategories("out");
    const bakery = stored.get(payeeOf({ counterparty: payees[0] }).key);
    expect(bakery).toMatchObject({ category: "groceries", source: "model", confidence: 0.7, basedOnTransactions: 1 });
    expect(bakery?.source === "model" && bakery.logId).toMatch(/^log-/);
    // Sealed: the payee's name is nowhere in the table.
    const raw = await env.FINANCE_DB.prepare("SELECT payee_hash, sealed FROM payee_categories").all();
    expect(JSON.stringify(raw.results)).not.toContain(unique);

    run.mockClear();
    const second = await categorisePayees(opened, ai);
    expect(second).toMatchObject({ due: 1, decided: 0, failed: 1 });
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("asks about every stored payee, however long ago it was paid", async () => {
    const unique = crypto.randomUUID().slice(0, 8);
    const opened = store();
    const today = new Date().toISOString().slice(0, 10);
    const longAgo = addDays(today, -600);
    const storageId = `categories-${crypto.randomUUID()}`;
    await opened.save(storageId, { dateFrom: longAgo, dateTo: today },
      [spend(`Old shop ${unique}`, "3.00", longAgo)], { complete: true, now: Date.now() });
    await opened.saveDirectory({ accounts: [{ provider: "enable_banking", storageId, account: accounts[0]! }], connections: [], savedAt: Date.now() });
    const { ai } = fakeModel(() => ({ choice: "shopping", confidence: 0.8 }));
    expect(await categorisePayees(opened, ai)).toMatchObject({ due: 1, decided: 1 });
    expect((await opened.payeeCategories("out")).get(payeeOf({ counterparty: `Old shop ${unique}` }).key))
      .toMatchObject({ category: "shopping", source: "model" });
  });

  it("stops asking once the gateway refuses a call, and leaves the rest for the next run", async () => {
    const unique = crypto.randomUUID().slice(0, 8);
    const payees = [..."abcdefghijklmnopqrst"].map((letter) => `Shop ${letter}${letter} ${unique}`);
    const opened = await storeWith(payees);
    const { ai, run } = fakeModel(() => 402);
    const warn = vi.spyOn(console, "warn");
    const result = await categorisePayees(opened, ai);
    // The gateway's own reason is logged: error code and the balance it saw.
    expect(warn.mock.calls.flat().join("\n")).toContain("availableBalanceCents");
    warn.mockRestore();
    // Calls already under way finish; no new ones start.
    expect(run.mock.calls.length).toBeLessThan(20);
    expect(result).toMatchObject({ due: 20, decided: 0, failed: run.mock.calls.length, skipped: 20 - run.mock.calls.length });
  });

  it("searches the web once for an unsure card payee, asks again with what it found, and keeps it", async () => {
    const unique = crypto.randomUUID().slice(0, 8);
    const [bar, transfer, person, sure] = [`Luna Snc ${unique}`, `Rent ${unique}`, `Luca ${unique}`, `Esselunga ${unique}`];
    const opened = await storeWith([bar, transfer, person, sure],
      (payee) => (payee === transfer ? { bankTransactionCode: "TRANSFER" } : { bankTransactionCode: "CARD_PAYMENT" }));
    const { ai, run, websearch } = fakeModel((state) => {
      if (state.payee.startsWith("Esselunga")) return { choice: "groceries", confidence: 0.8 };
      if (state.payee.startsWith("Luca")) return { choice: "people", confidence: 0.2 };
      return state.web?.length ? { choice: "eating_out", confidence: 0.6 } : { choice: "other", confidence: 0.1 };
    }, () => [{ title: "Luna Snc | Bar a Townville", description: "Attività di   somministrazione\ndi bevande" }]);

    const first = await categorisePayees(opened, ai);
    expect(first).toMatchObject({ due: 4, decided: 4, searched: 1, searchFailed: 0, uncertain: 2 });
    // Only the unsure card payee, by name, through the gateway with Linkup.
    expect(websearch.mock.calls).toEqual([[{ gatewayId: "test-gateway", query: payeeOf({ counterparty: bar }).name, provider: "linkup", limit: 3 }]]);
    const [, input, options] = run.mock.calls.find(([, asked]) => (asked as { state: PayeeContext }).state.web)!;
    expect(input).toMatchObject({
      state: { web: [{ title: "Luna Snc | Bar a Townville", description: "Attività di somministrazione di bevande" }] },
      questions: { category: { instructions: expect.stringContaining("web lists the top web search results") } },
    });
    expect(options.gateway.metadata).toMatchObject({ web: true });
    // One merchant-name call for the three card payees, then the categories.
    expect(run).toHaveBeenCalledTimes(6);

    const stored = (await opened.payeeCategories("out")).get(payeeOf({ counterparty: bar }).key);
    expect(stored).toMatchObject({ category: "eating_out", confidence: 0.6, web: [{ title: "Luna Snc | Bar a Townville" }] });
    // Sealed like the rest of the answer.
    const raw = await env.FINANCE_DB.prepare("SELECT sealed FROM payee_categories").all();
    expect(JSON.stringify(raw.results)).not.toContain("Townville");

    // Decided again under a newer list: what was found is reused, not searched again.
    await opened.savePayeeCategories("out", [{ ...stored as ModelCategory, version: CATEGORY_VERSION - 1 }]);
    websearch.mockClear();
    run.mockClear();
    await categorisePayees(opened, ai);
    expect(websearch).not.toHaveBeenCalled();
    expect((run.mock.calls[0]![1] as { state: PayeeContext }).state.web).toEqual(stored!.web);
  });

  it("counts gateway calls, searches included, against the run's budget", async () => {
    const unique = crypto.randomUUID().slice(0, 8);
    const payees = Array.from({ length: 60 }, (_, index) => `Merchant ${String.fromCharCode(97 + (index % 26))}${String.fromCharCode(97 + Math.floor(index / 26))} ${unique}`);
    const opened = await storeWith(payees, () => ({ bankTransactionCode: "CARD_PAYMENT" }));
    const { ai, run, websearch } = fakeModel(() => ({ choice: "shopping", confidence: 0.2 }), () => [{ title: "A shop" }]);
    const result = await categorisePayees(opened, ai);
    // Three calls per payee: 60 payees would take 180. Payees under way when the budget runs out finish.
    const calls = run.mock.calls.length + websearch.mock.calls.length;
    expect(calls).toBeGreaterThanOrEqual(MAX_CALLS_PER_RUN);
    expect(calls).toBeLessThanOrEqual(MAX_CALLS_PER_RUN + 3 * 6);
    expect(result.skipped).toBeGreaterThan(0);
    expect(result.decided + result.skipped).toBe(result.due);
  });

  it("keeps the first answer when a search fails or finds nothing, and stops when the gateway refuses it", async () => {
    const unique = crypto.randomUUID().slice(0, 8);
    const [broken, unknown] = [`Broken ${unique}`, `Nowhere ${unique}`];
    const opened = await storeWith([broken, unknown], () => ({ bankTransactionCode: "CARD_PAYMENT" }));
    const { ai, run } = fakeModel(() => ({ choice: "shopping", confidence: 0.2 }), (query) => (query.startsWith("Broken") ? 500 : []));
    const result = await categorisePayees(opened, ai);
    expect(result).toMatchObject({ decided: 2, searched: 2, searchFailed: 1, failed: 0 });
    expect(run).toHaveBeenCalledTimes(2);
    const stored = await opened.payeeCategories("out");
    expect(stored.get(payeeOf({ counterparty: broken }).key)?.web).toBeUndefined();
    // Nothing found is remembered, so it is not searched again.
    expect(stored.get(payeeOf({ counterparty: unknown }).key)?.web).toEqual([]);

    // The second question refused after a search: the first answer and the results are kept.
    const second = await storeWith([`Second ${unique}`], () => ({ bankTransactionCode: "CARD_PAYMENT" }));
    const { ai: refusing, websearch } = fakeModel((state) => (state.web ? 429 : { choice: "shopping", confidence: 0.2 }), () => [{ title: "A shop" }]);
    expect(await categorisePayees(second, refusing)).toMatchObject({ decided: 1, keptFirst: 1, failed: 0, searched: 1 });
    expect((await second.payeeCategories("out")).get(payeeOf({ counterparty: `Second ${unique}` }).key))
      .toMatchObject({ category: "shopping", confidence: 0.2, web: [{ title: "A shop", description: "" }] });
    await categorisePayees(second, refusing);
    expect(websearch).toHaveBeenCalledTimes(1);

    const refused = await storeWith([`Refused ${unique}`], () => ({ bankTransactionCode: "CARD_PAYMENT" }));
    const { ai: noCredit } = fakeModel(() => ({ choice: "shopping", confidence: 0.2 }), () => 402);
    expect(await categorisePayees(refused, noCredit)).toMatchObject({ decided: 0, failed: 1 });
  });

  it("never replaces a category the owner sets while a run is deciding it", async () => {
    const name = `Racing ${crypto.randomUUID().slice(0, 8)}`;
    const key = payeeOf({ counterparty: name }).key;
    const opened = await storeWith([name]);
    const { ai, run } = fakeModel(() => ({ choice: "shopping", confidence: 0.9 }));
    run.mockImplementationOnce(async (...args) => {
      // The owner answers while the model is still thinking.
      await storedData(opened).setCategory(key, { direction: "out", category: "groceries" });
      return run.getMockImplementation()!(...args);
    });
    await categorisePayees(opened, ai, Date.now() - 1_000);
    expect((await opened.payeeCategories("out")).get(key)).toMatchObject({ source: "you", category: "groceries" });
  });

  it("keeps each answer as it comes, so a failed save loses only that payee's", async () => {
    const unique = crypto.randomUUID().slice(0, 8);
    const opened = await storeWith([`Kept ${unique}`, `Lost ${unique}`]);
    const { ai } = fakeModel(() => ({ choice: "shopping", confidence: 0.9 }));
    const save = opened.savePayeeCategories.bind(opened);
    vi.spyOn(opened, "savePayeeCategories").mockImplementation(async (direction, entries) => {
      if (entries.some(({ payeeKey }) => payeeKey.startsWith("lost"))) throw new Error("D1 busy");
      return save(direction, entries);
    });
    expect(await categorisePayees(opened, ai)).toMatchObject({ due: 2, decided: 1, failed: 1, skipped: 0 });
    expect([...(await opened.payeeCategories("out")).keys()]).toContain(payeeOf({ counterparty: `Kept ${unique}` }).key);
  });

  it("leaves out a stored row that no longer fits the category list, instead of failing every analysis", async () => {
    const name = `Renamed ${crypto.randomUUID().slice(0, 8)}`;
    const key = payeeOf({ counterparty: name }).key;
    const opened = await storeWith([name]);
    await opened.savePayeeCategories("out", [{ ...owner(key, "groceries"), category: "retired_category" as SpendingCategory }]);
    expect((await opened.payeeCategories("out")).has(key)).toBe(false);
    expect(await opened.payeeCategory("out", key)).toBeUndefined();
    // Undecided again, so the model is asked.
    const { ai } = fakeModel(() => ({ choice: "groceries", confidence: 0.9 }));
    expect(await categorisePayees(opened, ai)).toMatchObject({ due: 1, decided: 1 });
  });

  it("sets the category of the payee a merged name counts under", async () => {
    const head = payeeOf({ counterparty: `Head ${crypto.randomUUID().slice(0, 8)}` }).key;
    const alias = `${head} milano`;
    await store().saveSamePayees([{ payeeKey: alias, payee: alias, sameAsKey: head, sameAs: head, same: true, source: "you", decidedAt: 1 }]);
    expect(await storedData(store()).setCategory(alias, { direction: "out", category: "groceries" })).toBe(head);
    const stored = await store().payeeCategories("out");
    expect(stored.get(head)).toMatchObject({ category: "groceries", source: "you" });
    expect(stored.has(alias)).toBe(false);
    // Handing it back also hands back what the owner set on the name before the merge.
    await store().savePayeeCategories("out", [owner(alias, "shopping")]);
    expect(await storedData(store()).setCategory(alias, { direction: "out", category: null })).toBe(head);
    const handedBack = await store().payeeCategories("out");
    expect(handedBack.has(head)).toBe(false);
    expect(handedBack.has(alias)).toBe(false);
  });

  it("keeps what a search found when the owner sets the category", async () => {
    const key = payeeOf({ counterparty: `Searched ${crypto.randomUUID().slice(0, 8)}` }).key;
    await store().savePayeeCategories("out", [decision(key, "shopping", { web: [{ title: "A shop", description: "" }] })]);
    await storedData(store()).setCategory(key, { direction: "out", category: "home" });
    expect((await store().payeeCategories("out")).get(key)).toEqual({
      payeeKey: key, category: "home", source: "you", decidedAt: expect.any(Number), web: [{ title: "A shop", description: "" }],
    });
  });

  it("keeps the owner's category, tells the gateway whether the model was right, and hands a payee back on null", async () => {
    const { ai, patchLog } = fakeModel(() => new Error("unused"));
    const data = storedData(store(), ai);
    const gateway = vi.mocked(ai.gateway);
    const payee = payeeOf({ counterparty: `Owner ${crypto.randomUUID().slice(0, 8)}` }).key;
    const agreed = payeeOf({ counterparty: `Agreed ${crypto.randomUUID().slice(0, 8)}` }).key;
    await store().savePayeeCategories("out", [
      decision(payee, "people", { logId: "log-wrong" }),
      decision(agreed, "groceries", { logId: "log-right" }),
    ]);

    await data.setCategory(payee, { direction: "out", category: "transfers" });
    await data.setCategory(agreed, { direction: "out", category: "groceries" });
    expect((await store().payeeCategories("out")).get(payee)).toMatchObject({ category: "transfers", source: "you" });
    expect(patchLog.mock.calls).toEqual([
      ["log-wrong", { feedback: -1, metadata: { ownerCategory: "transfers" } }],
      ["log-right", { feedback: 1, metadata: { ownerCategory: "groceries" } }],
    ]);
    expect(gateway.mock.calls).toEqual([["test-gateway"], ["test-gateway"]]);

    // A second correction is the owner's own: no model answer to give feedback on.
    await data.setCategory(payee, { direction: "out", category: "people" });
    expect(patchLog).toHaveBeenCalledTimes(2);
    await data.setCategory(payee, { direction: "out", category: null });
    expect((await store().payeeCategories("out")).has(payee)).toBe(false);
  });
});

describe("income categories and money back", () => {
  const transactions = [
    receive("Acme Payroll", "2000.00", "2026-11-01"),
    receive("Points Club", "0.95", "2026-11-02"),
    // Paid back more than was paid to him: income by the rules, not a refund of that payment.
    spend("Luca Rossi", "20.00", "2026-11-03"),
    receive("Luca Rossi", "30.00", "2026-11-25"),
    receive("My Other Bank", "500.00", "2026-11-04"),
    receive("Unsure Payer", "40.00", "2026-11-05"),
  ];
  const view = (analyzed: ReturnType<typeof analyzeTransactions>["analyzed"]) =>
    analyzed.map(({ payee, kind, category, categorySource }) => ({ payee: payee.key, kind, category, categorySource }));

  it("labels income by its payee's income category, and turns money back into refunds and own money into transfers", () => {
    const { analyzed } = analyzeTransactions(transactions, accounts, decisions(
      new Map([["luca rossi", owner("luca rossi", "people")]]),
      new Map<string, IncomeDecision>([
        ["acme payroll", incomeDecision("acme payroll", "work")],
        ["points club", incomeDecision("points club", "money_back", { confidence: 0.6 })],
        ["luca rossi", { payeeKey: "luca rossi", category: "money_back", source: "you", decidedAt: 1 }],
        ["my other bank", incomeDecision("my other bank", "transfers", { confidence: 0.7 })],
        // Money back changes the totals: below 0.5 it does not apply, and the income stays undecided.
        ["unsure payer", incomeDecision("unsure payer", "money_back", { confidence: 0.45 })],
      ]),
    ));
    expect(view(analyzed)).toEqual([
      { payee: "acme payroll", kind: "income", category: "work", categorySource: "model" },
      // Money back from a payee never paid counts as money back.
      { payee: "points club", kind: "refund", category: "money_back", categorySource: "model" },
      { payee: "luca rossi", kind: "spending", category: "people", categorySource: "you" },
      { payee: "my other bank", kind: "internal_transfer", category: "transfers", categorySource: "model" },
      { payee: "unsure payer", kind: "income", category: "uncategorised", categorySource: undefined },
      // A share paid back counts under the payee's spending category, as any refund.
      { payee: "luca rossi", kind: "refund", category: "people", categorySource: "you" },
    ]);
    expect(analyzed.find(({ payee }) => payee.key === "points club")!.kindReason).toContain("money back");
    expect(analyzed.find(({ kind, payee }) => kind === "refund" && payee.key === "luca rossi")!.kindReason).toContain("you put this payee's income in money back");
    expect(analyzed.find(({ payee }) => payee.key === "my other bank")!.kindReason).toContain("own accounts");
  });

  it("decides money in by the income list alone, apart from the owner's transfers", () => {
    const spending = new Map([["luca rossi", decision("luca rossi", "transfers", { confidence: 0.8 })]]);
    const yours = (category: IncomeCategory) =>
      new Map<string, IncomeDecision>([["luca rossi", { payeeKey: "luca rossi", category, source: "you", decidedAt: 1 }]]);
    const family = analyzeTransactions(transactions, accounts, decisions(spending, yours("family"))).analyzed
      .filter(({ payee }) => payee.key === "luca rossi");
    expect(family.map(({ kind, category }) => ({ kind, category }))).toEqual([
      // Money out still follows the spending answer.
      { kind: "internal_transfer", category: "transfers" },
      { kind: "income", category: "family" },
    ]);
    const back = analyzeTransactions(transactions, accounts, decisions(spending, yours("money_back"))).analyzed;
    expect(back.find(({ payee, transaction }) => payee.key === "luca rossi" && transaction.direction === "credit")).toMatchObject({ kind: "refund" });
    // Still listed among income payees, so the owner sees their choice applied.
    const income = yours("family");
    const { analyzed } = analyzeTransactions(transactions, accounts, decisions(spending, income));
    expect(payeeContexts("in", analyzed, accounts, decisions(spending, income)).has("luca rossi")).toBe(true);
    // Labelled by the decision that moved it: the owner's income transfers, not the model's spending one.
    expect(analyzeTransactions(transactions, accounts, decisions(spending, yours("transfers"))).analyzed
      .find(({ payee, transaction }) => payee.key === "luca rossi" && transaction.direction === "credit"))
      .toMatchObject({ kind: "internal_transfer", category: "transfers", categorySource: "you" });
    // The model's income answer decides too: the model's spending transfers covers money out only.
    const model = new Map([["luca rossi", incomeDecision("luca rossi", "family")]]);
    expect(analyzeTransactions(transactions, accounts, decisions(spending, model)).analyzed
      .find(({ payee, transaction }) => payee.key === "luca rossi" && transaction.direction === "credit"))
      .toMatchObject({ kind: "income", category: "family", categorySource: "model", categoryList: "in" });
  });

  it("never lets the owner's category in one list overrule the model's in the other, except transfers", () => {
    // The owner's spending people says nothing about money in: the model's income transfers applies,
    // and pairing and the kind agree.
    const people = decisions(new Map([["luca rossi", owner("luca rossi", "people")]]), new Map([["luca rossi", incomeDecision("luca rossi", "transfers")]]));
    const credit = analyzeTransactions(transactions, accounts, people).analyzed
      .find(({ payee, transaction }) => payee.key === "luca rossi" && transaction.direction === "credit")!;
    expect(credit).toMatchObject({ kind: "internal_transfer", category: "transfers", categorySource: "model", categoryList: "in" });
    expect(saysNotOwnMoney(credit, people)).toBe(false);
    // The owner's income transfers covers money out too, over the model's spending answer.
    const yours = decisions(new Map([["luca rossi", decision("luca rossi", "people")]]),
      new Map<string, IncomeDecision>([["luca rossi", { payeeKey: "luca rossi", category: "transfers", source: "you", decidedAt: 1 }]]));
    expect(analyzeTransactions(transactions, accounts, yours).analyzed
      .find(({ payee, transaction }) => payee.key === "luca rossi" && transaction.direction === "debit"))
      .toMatchObject({ kind: "internal_transfer", category: "transfers", categorySource: "you", categoryList: "in" });
  });

  it("counts cashback wording as money back until the model or the owner decides the payee's income category", () => {
    const cashback = [receive("Revolut", "0.95", "2026-11-01", { description: "Pro Cashback from plan" })];
    const credit = (categories: ReturnType<typeof decisions>) => analyzeTransactions(cashback, accounts, categories).analyzed[0]!;
    expect(credit(decisions(new Map()))).toMatchObject({
      kind: "refund", ruleKind: "income", category: "money_back", categorySource: "kind", categoryList: "in",
    });
    expect(credit(decisions(new Map())).kindReason).toContain("cashback");
    // Listed among income payees, so the model is asked and the owner can change it.
    const { analyzed } = analyzeTransactions(cashback, accounts, NO_DECISIONS);
    expect(payeeContexts("in", analyzed, accounts, NO_DECISIONS).has("revolut")).toBe(true);
    // An unsure model answer has not decided: the wording still applies.
    expect(credit(decisions(new Map(), new Map([["revolut", incomeDecision("revolut", "interest", { confidence: 0.2 })]]))))
      .toMatchObject({ kind: "refund", category: "money_back", categorySource: "kind" });
    // A confident model answer, or the owner's, decides instead.
    expect(credit(decisions(new Map(), new Map([["revolut", incomeDecision("revolut", "interest")]]))))
      .toMatchObject({ kind: "income", category: "interest", categorySource: "model" });
    const yours = decisions(new Map(), new Map<string, IncomeDecision>([["revolut", { payeeKey: "revolut", category: "interest", source: "you", decidedAt: 1 }]]));
    expect(credit(yours)).toMatchObject({ kind: "income", category: "interest", categorySource: "you" });
  });

  it("keeps a payment the bank calls cashback as spending: cash back at the till is money out", () => {
    const debit = analyzeTransactions([spend("Tesco", "20.00", "2026-11-01", { description: "TESCO STORES CASHBACK" })], accounts).analyzed[0]!;
    expect(debit).toMatchObject({ kind: "spending", category: "uncategorised", categoryList: "out" });
  });

  it("lets the owner set each of a payee's lists, the transfers in one leaving the other's own choice alone", () => {
    const pot = [spend("Pot", "100.00", "2026-11-01"), receive("Pot", "1.20", "2026-11-30")];
    const yoursIn = (category: IncomeCategory) => new Map<string, IncomeDecision>([["pot", { payeeKey: "pot", category, source: "you", decidedAt: 1 }]]);
    // Spending transfers (a savings pot), its interest kept as interest.
    const savings = analyzeTransactions(pot, accounts, decisions(new Map([["pot", owner("pot", "transfers")]]), yoursIn("interest"))).analyzed;
    expect(savings.map(({ kind, category, categorySource, categoryList }) => ({ kind, category, categorySource, categoryList }))).toEqual([
      { kind: "internal_transfer", category: "transfers", categorySource: "you", categoryList: "out" },
      { kind: "income", category: "interest", categorySource: "you", categoryList: "in" },
    ]);
    // And the mirror: income transfers, payments to it kept as the owner's spending category.
    const mirror = analyzeTransactions(pot, accounts, decisions(new Map([["pot", owner("pot", "people")]]), yoursIn("transfers"))).analyzed;
    expect(mirror.map(({ kind, category, categoryList }) => ({ kind, category, categoryList }))).toEqual([
      { kind: "spending", category: "people", categoryList: "out" },
      { kind: "internal_transfer", category: "transfers", categoryList: "in" },
    ]);
  });

  it("keeps money in from a payee the owner gave an income category as income, even after paying them as much", () => {
    const partner = [spend("Sam Other", "50.00", "2026-11-01"), receive("Sam Other", "30.00", "2026-11-05")];
    const credit = (categories: ReturnType<typeof decisions>) => analyzeTransactions(partner, accounts, categories).analyzed
      .find(({ transaction }) => transaction.direction === "credit")!;
    // Undecided, or decided by the model: paid as much shortly before, so a refund.
    expect(credit(decisions(new Map()))).toMatchObject({ kind: "refund" });
    expect(credit(decisions(new Map(), new Map([["sam other", incomeDecision("sam other", "family")]])))).toMatchObject({ kind: "refund" });
    // The owner's income category says it is income; money_back keeps it a refund.
    const yours = (category: IncomeCategory) =>
      decisions(new Map(), new Map<string, IncomeDecision>([["sam other", { payeeKey: "sam other", category, source: "you", decidedAt: 1 }]]));
    expect(credit(yours("family"))).toMatchObject({ kind: "income", category: "family", categorySource: "you" });
    expect(credit(yours("money_back"))).toMatchObject({ kind: "refund" });
  });

  it("says which of the payee's lists decides each transaction's category", () => {
    const spending = new Map<string, PayeeCategory>([
      ["luca rossi", decision("luca rossi", "transfers", { confidence: 0.8 })],
      ["shop", owner("shop", "shopping")],
    ]);
    const income = new Map([["shop", incomeDecision("shop", "money_back")]]);
    const shop = [spend("Shop", "20.00", "2026-11-01"), receive("Shop", "20.00", "2026-11-02")];
    const { analyzed } = analyzeTransactions([...transactions, ...shop], accounts, decisions(spending, income));
    const list = (key: string, direction: "debit" | "credit") =>
      analyzed.find(({ payee, transaction }) => payee.key === key && transaction.direction === direction)!.categoryList;
    // Undecided income: the income list would decide it.
    expect(list("acme payroll", "credit")).toBe("in");
    // The model's spending transfers answer covers money out only: money in is the income list's.
    expect(list("luca rossi", "credit")).toBe("in");
    expect(list("luca rossi", "debit")).toBe("out");
    // A refund counts under the shop's spending category, whatever its income one.
    expect(analyzed.find(({ payee, kind }) => payee.key === "shop" && kind === "refund")!.categoryList).toBe("out");
  });

  it("carries the owner's category on a merged name to the payee it counts under, unless that payee has the owner's own", () => {
    const merged = (payeeKey: string, sameAsKey: string): [string, OwnerSamePayee] =>
      [payeeKey, { payeeKey, payee: payeeKey, sameAsKey, sameAs: sameAsKey, same: true, source: "you", decidedAt: 1 }];
    const same = new SamePayees(new Map([merged("other", "sam o"), merged("sam", "sam o"), merged("old shop", "shop"), merged("so", "sam o")]));
    const yours = (payeeKey: string, category: IncomeCategory, decidedAt: number): IncomeDecision => ({ payeeKey, category, source: "you", decidedAt });
    const stored = decisions(
      new Map<string, PayeeCategory>([["shop", owner("shop", "shopping")], ["old shop", owner("old shop", "groceries")], ["sam o", decision("sam o", "people")]]),
      new Map<string, IncomeDecision>([
        ["other", yours("other", "money_back", 2)],
        ["sam", yours("sam", "family", 1)],
        // The model's answer on a name is not carried: the model is asked about the payee itself.
        ["so", incomeDecision("so", "work", { decidedAt: 9 })],
      ]),
    );
    const folded = mergedDecisions(stored, same);
    // The newest of the owner's answers on the names.
    expect(folded.in.get("sam o")).toMatchObject({ payeeKey: "sam o", category: "money_back", source: "you" });
    // The payee's own answer from the owner wins over its names'.
    expect(folded.out.get("shop")).toMatchObject({ category: "shopping" });
    // Over the model's answer on the payee itself, the owner's on a name wins only in its list.
    expect(folded.out.get("sam o")).toMatchObject({ source: "model" });
    // The names keep their own, for when the merge is undone.
    expect(folded.in.get("other")).toMatchObject({ category: "money_back" });
    expect(mergedDecisions(stored, new SamePayees()).in).toBe(stored.in);
  });

  it("applies an income label from 0.35 confidence and leaves undecided income uncategorised", () => {
    const { analyzed } = analyzeTransactions(transactions, accounts, decisions(new Map(), new Map([
      ["acme payroll", incomeDecision("acme payroll", "work", { confidence: 0.36 })],
      ["unsure payer", incomeDecision("unsure payer", "family", { confidence: 0.3 })],
    ])));
    expect(analyzed[0]).toMatchObject({ kind: "income", category: "work" });
    expect(analyzed.find(({ payee }) => payee.key === "unsure payer")).toMatchObject({ kind: "income", category: "uncategorised" });
  });

  it("asks about payees that send income, keeps those moved by their income category, and never about a shop's refund", () => {
    const shop = [spend("Shop", "20.00", "2026-11-01"), receive("Shop", "20.00", "2026-11-02")];
    const income = new Map([["points club", incomeDecision("points club", "money_back")]]);
    const { analyzed } = analyzeTransactions([...transactions, ...shop], accounts, decisions(new Map(), income));
    const contexts = payeeContexts("in", analyzed, accounts, decisions(new Map(), income));
    expect([...contexts.keys()].sort()).toEqual(["acme payroll", "luca rossi", "my other bank", "points club", "unsure payer"]);
    expect(contexts.get("acme payroll")).toMatchObject({ direction: "in", transactions: 1, typicalAmounts: ["2000.00 EUR"] });
    expect(contexts.get("luca rossi")).toMatchObject({ direction: "in and out" });
  });

  it("asks Clef the income question after the spending ones, never searches, and stores the answers apart", async () => {
    // Letters only: payee names lose codes and numbers, and other tests in this file share the store.
    const unique = crypto.randomUUID().slice(0, 8).replace(/\d/g, (digit) => "ghijklmnop"[Number(digit)]!);
    const today = new Date().toISOString().slice(0, 10);
    const opened = store();
    const storageId = `income-${crypto.randomUUID()}`;
    await opened.save(storageId, { dateFrom: "2026-01-01", dateTo: today }, [
      spend(`Bakery ${unique}`, "3.00", today),
      receive(`Employer ${unique}`, "2000.00", today),
      receive(`Rewards ${unique}`, "1.00", today, { bankTransactionCode: "CARD_PAYMENT" }),
    ], { complete: true, now: Date.now() });
    await opened.saveDirectory({ accounts: [{ provider: "enable_banking", storageId, account: accounts[0]! }], connections: [], savedAt: Date.now() });
    const { ai, run, websearch } = fakeModel((state) => {
      if (state.direction === "out") return { choice: "groceries", confidence: 0.8 };
      // Unsure about a card payee: a spending payee would be searched, an income one never.
      return state.payee.startsWith("Rewards") ? { choice: "money_back", confidence: 0.3 } : { choice: "work", confidence: 0.8 };
    });

    const result = await categorisePayees(opened, ai);
    expect(result).toMatchObject({
      due: 1, decided: 1,
      income: { payees: 2, due: 2, decided: 2, uncertain: 1, moneyBack: 0, transfers: 0, failed: 0, skipped: 0 },
    });
    expect(websearch).not.toHaveBeenCalled();
    const incomeCalls = run.mock.calls.filter(([, , options]) => options.gateway.metadata?.question === "income_category");
    expect(incomeCalls).toHaveLength(2);
    expect(incomeCalls[0]![2].gateway.metadata).toMatchObject({ version: INCOME_CATEGORY_VERSION });
    const criteria = (incomeCalls[0]![1] as { questions: { category: { criteria: Record<string, string> } } }).questions.category.criteria;
    expect(Object.keys(criteria)).toContain("money_back");

    const employer = payeeOf({ counterparty: `Employer ${unique}` }).key;
    expect((await opened.payeeCategories("in")).get(employer)).toMatchObject({ category: "work", source: "model", version: INCOME_CATEGORY_VERSION });
    expect((await opened.payeeCategories("out")).has(employer)).toBe(false);
    const raw = await env.FINANCE_DB.prepare("SELECT payee_hash, sealed FROM payee_income_categories").all();
    expect(JSON.stringify(raw.results)).not.toContain(unique);

    // Decided: not asked again.
    run.mockClear();
    expect(await categorisePayees(opened, ai)).toMatchObject({ income: { due: 0 } });
    expect(run).not.toHaveBeenCalled();
  });

  it("counts income questions against the run's budget, after the spending ones", async () => {
    const unique = crypto.randomUUID().slice(0, 8).replace(/\d/g, (digit) => "ghijklmnop"[Number(digit)]!);
    const name = (prefix: string, index: number) => `${prefix} ${String.fromCharCode(97 + (index % 26))}${String.fromCharCode(97 + Math.floor(index / 26))} ${unique}`;
    const today = new Date().toISOString().slice(0, 10);
    const opened = store();
    const storageId = `income-${crypto.randomUUID()}`;
    await opened.save(storageId, { dateFrom: "2026-01-01", dateTo: today }, [
      ...Array.from({ length: 60 }, (_, index) => spend(name("Merchant", index), "3.00", today, { bankTransactionCode: "CARD_PAYMENT" })),
      ...Array.from({ length: 10 }, (_, index) => receive(name("Sender", index), "50.00", today)),
    ], { complete: true, now: Date.now() });
    await opened.saveDirectory({ accounts: [{ provider: "enable_banking", storageId, account: accounts[0]! }], connections: [], savedAt: Date.now() });
    const { ai, run, websearch } = fakeModel(() => ({ choice: "shopping", confidence: 0.2 }), () => [{ title: "A shop" }]);

    const result = await categorisePayees(opened, ai);
    const calls = run.mock.calls.length + websearch.mock.calls.length;
    expect(calls).toBeLessThanOrEqual(MAX_CALLS_PER_RUN + 3 * 6);
    // The spending questions took the budget: every income payee waits for the next run.
    expect(result.income).toMatchObject({ due: 10, decided: 0, skipped: 10 });
    expect(run.mock.calls.some(([, , options]) => options.gateway.metadata?.question === "income_category")).toBe(false);
  });

  it("leaves the income questions for the next run when the history can't be read again", async () => {
    const unique = crypto.randomUUID().slice(0, 8).replace(/\d/g, (digit) => "ghijklmnop"[Number(digit)]!);
    const today = new Date().toISOString().slice(0, 10);
    const opened = store();
    const storageId = `income-${crypto.randomUUID()}`;
    await opened.save(storageId, { dateFrom: "2026-01-01", dateTo: today }, [
      spend(`Bakery ${unique}`, "3.00", today),
      receive(`Employer ${unique}`, "2000.00", today),
    ], { complete: true, now: Date.now() });
    await opened.saveDirectory({ accounts: [{ provider: "enable_banking", storageId, account: accounts[0]! }], connections: [], savedAt: Date.now() });
    const { ai, run } = fakeModel(() => ({ choice: "groceries", confidence: 0.8 }));
    // The second read fails, not for the store: answers from the first could be wrong for good.
    const view = opened.view.bind(opened);
    let reads = 0;
    vi.spyOn(opened, "view").mockImplementation(async (...args) => {
      reads += 1;
      if (reads === 2) throw new Error("analysis bug");
      return view(...args);
    });

    const result = await categorisePayees(opened, ai);
    expect(result).toMatchObject({ decided: 1, income: { due: 1, decided: 0, failed: 0, skipped: 1 } });
    expect(result.stoppedBy).toBeUndefined();
    expect(run.mock.calls.some(([, , options]) => options.gateway.metadata?.question === "income_category")).toBe(false);
  });

  it("asks the income question in the same run about a payee the spending answers just put in transfers", async () => {
    const unique = crypto.randomUUID().slice(0, 8).replace(/\d/g, (digit) => "ghijklmnop"[Number(digit)]!);
    const today = new Date().toISOString().slice(0, 10);
    const opened = store();
    const storageId = `income-${crypto.randomUUID()}`;
    // Money back from a payee just paid as much reads as a refund, until its payments are transfers.
    await opened.save(storageId, { dateFrom: "2026-01-01", dateTo: today }, [
      spend(`Pot ${unique}`, "100.00", today),
      receive(`Pot ${unique}`, "40.00", today),
    ], { complete: true, now: Date.now() });
    await opened.saveDirectory({ accounts: [{ provider: "enable_banking", storageId, account: accounts[0]! }], connections: [], savedAt: Date.now() });
    const { ai } = fakeModel(() => ({ choice: "transfers", confidence: 0.9 }));

    const result = await categorisePayees(opened, ai);
    expect(result).toMatchObject({ decided: 1, transfers: 1, income: { due: 1, decided: 1, transfers: 1 } });
    const pot = payeeOf({ counterparty: `Pot ${unique}` }).key;
    expect((await opened.payeeCategories("in")).get(pot)).toMatchObject({ category: "transfers", source: "model" });
  });

  it("saves the owner's income category apart from the spending one, with feedback, and hands it back on null", async () => {
    const { ai, patchLog } = fakeModel(() => new Error("unused"));
    const data = storedData(store(), ai);
    const payee = payeeOf({ counterparty: `Friend ${crypto.randomUUID().slice(0, 8)}` }).key;
    await store().savePayeeCategories("in", [incomeDecision(payee, "people", { logId: "log-income" })]);
    await data.setCategory(payee, { direction: "out", category: "people" });
    await data.setCategory(payee, { direction: "in", category: "money_back" });
    expect((await store().payeeCategories("out")).get(payee)).toMatchObject({ category: "people", source: "you" });
    expect((await store().payeeCategories("in")).get(payee)).toMatchObject({ category: "money_back", source: "you" });
    expect(patchLog.mock.calls).toEqual([["log-income", { feedback: -1, metadata: { ownerCategory: "money_back" } }]]);
    await data.setCategory(payee, { direction: "in", category: null });
    expect((await store().payeeCategories("in")).has(payee)).toBe(false);
    expect((await store().payeeCategories("out")).has(payee)).toBe(true);
  });
});
