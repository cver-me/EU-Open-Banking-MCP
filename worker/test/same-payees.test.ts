import { env } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";
import { findRecurring } from "../src/analysis/recurring";
import { payeeOf } from "../src/analysis/payee";
import {
  MERCHANT_NAME_VERSION,
  merchantNamesDue,
  SAME_PAYEE_VERSION,
  samePayeeCandidates,
  samePayeesDue,
} from "../src/analysis/same-payee-pairs";
import { SamePayees, samePayeeSchema, type ModelSamePayee, type SamePayee } from "../src/analysis/same-payees";
import type { AccountSummary, Transaction } from "../src/finance";
import { categorisePayees, type DecisionModel } from "../src/store/categorise";
import { askMerchantNames } from "../src/store/decision-model";
import { storedData } from "../src/store/stored-reads";
import { TransactionStore } from "../src/store/transaction-store";
import { shiftMonths } from "../src/analysis/periods";
import { todayIsoDate } from "../src/lib/dates";
import { merchantNamesCut, modelWith } from "./decision-model-fakes";

const KEY = "AQIDBAUGBwgJCgsMDQ4PEBESExQVFhcYGRobHB0eHyA=";
const key = (name: string) => payeeOf({ counterparty: name }).key;

describe("which payees may be one", () => {
  it("reads back a stored decision only when it is about two payees, or an owner's keep-apart", () => {
    const owner = { payeeKey: "bar uno", payee: "Bar Uno", sameAsKey: "", sameAs: "", same: false, source: "you", decidedAt: 1 };
    expect(samePayeeSchema.safeParse(owner).success).toBe(true);
    expect(samePayeeSchema.safeParse({ ...owner, same: true }).success).toBe(false);
    expect(samePayeeSchema.safeParse({ ...owner, sameAsKey: "bar uno", sameAs: "Bar Uno" }).success).toBe(false);
    expect(samePayeeSchema.safeParse({ ...owner, source: "model", confidence: 0.9, version: 1 }).success).toBe(false);
  });

  it("pairs a name cut short or followed by a place with the name it starts with", () => {
    const keys = [
      "go mobile it ricarica", "go mobile it ricaric milano",
      "luna snc di rossi macol", "luna snc di rossi maco", "luna snc di rossi maco vi",
      "bar alta porta", "bar alta porta via roma",
      "paypal", "paypal parkapp",
    ];
    expect(Object.fromEntries(samePayeeCandidates(keys))).toEqual({
      "go mobile it ricaric milano": "go mobile it ricarica",
      "luna snc di rossi maco": "luna snc di rossi macol",
      // The most specific name it starts with.
      "luna snc di rossi maco vi": "luna snc di rossi macol",
      "bar alta porta via roma": "bar alta porta",
      // Only a pair to ask about: the model is told processors carry other merchants' names.
      "paypal parkapp": "paypal",
    });
  });

  it("reads a name with its possessive s joined", () => {
    const keys = ["sainsbury s", "sainsburys s mrkts", "sainsburys superma", "sainsbury s mkts", "marks s"];
    expect(Object.fromEntries(samePayeeCandidates(keys))).toEqual({
      "sainsburys s mrkts": "sainsbury s",
      "sainsburys superma": "sainsbury s",
      "sainsbury s mkts": "sainsbury s",
    });
    // One name as compared: the longer key counts as the shorter, never the other way.
    expect(Object.fromEntries(samePayeeCandidates(["gail s", "gails"]))).toEqual({ "gail s": "gails" });
  });

  it("leaves names apart that only share a start or differ in the middle", () => {
    expect(samePayeeCandidates([
      "tollco citta sud", "tollco citta ovest", // branches named after different exits
      "fuelco townville", "fuelco via roma ss 9 km", // more than three words after
      "marks s", "marks spencer", // a one-letter cut says too little
      "unknown", "unknown shop",
      "bar torre centrale", "barolino", // a first word is never cut short
    ]).size).toBe(0);
  });

  it("pairs names whose merchant name, read without the town, is the same or starts the other", () => {
    const keys = [
      "tollco citta sud", "tollco nordia", "tollco centro sud", "tollco basso piano",
      "mediashop 6 v roma l", "mediashop townville",
      "go mobile it ricarica", "go mobile it ricaric milano",
      "tourco london", "tourco", // a name that is its own merchant name ranks first
      "bar torre", "bar alta porta", // no merchant name: the first word alone pairs nothing
    ];
    const merchants = new Map([
      ["tollco citta sud", "tollco"], ["tollco nordia", "tollco"], ["tollco centro sud", "tollco"],
      ["mediashop 6 v roma l", "mediashop 6"], ["mediashop townville", "mediashop"],
      ["go mobile it ricaric milano", "go mobile it ricaric"], ["tourco london", "tourco"],
    ]);
    expect(Object.fromEntries(samePayeeCandidates(keys, { merchants }))).toEqual({
      // One payee for every exit, the first by rank, so the decisions never loop.
      "tollco citta sud": "tollco nordia",
      "tollco centro sud": "tollco nordia",
      // No merchant name read (not paid by card): its own name starts with the merchant name.
      "tollco basso piano": "tollco nordia",
      "mediashop 6 v roma l": "mediashop townville",
      // The name rule comes first.
      "go mobile it ricaric milano": "go mobile it ricarica",
      "tourco london": "tourco",
    });
    // The busiest name, when the counts are known: Clef knows most about it.
    const busiest = samePayeeCandidates(keys, { merchants, transactions: new Map([["tollco centro sud", 9], ["tollco nordia", 1]]) });
    expect(busiest.get("tollco citta sud")).toBe("tollco centro sud");
    expect(busiest.has("tollco centro sud")).toBe(false);
    // With the card payees known, a pair needs one on either side, before the best is chosen.
    expect(samePayeeCandidates(keys, { merchants, cardPayees: new Set() }).size).toBe(0);
    expect(samePayeeCandidates(keys, { merchants, cardPayees: new Set(["tollco citta sud"]) }).get("tollco citta sud")).toBe("tollco nordia");
    // A name in a pair by name is not paired back by merchant name, however busy.
    const apple = samePayeeCandidates(["apple com bill", "apple com bill cork"], {
      merchants: new Map([["apple com bill cork", "apple com bill"]]), transactions: new Map([["apple com bill cork", 9], ["apple com bill", 1]]),
    });
    expect(Object.fromEntries(apple)).toEqual({ "apple com bill cork": "apple com bill" });
  });

  it("forgets the decision of a payee that others now count under, so the two never count as each other", () => {
    const merchants = new Map([["tollco nordia", "tollco"], ["tollco citta sud", "tollco"]]);
    // Nordia was asked about Citta Sud; Nordia is now the busier.
    const stored = new Map<string, SamePayee>([["tollco nordia", model("tollco nordia", "tollco citta sud", true)]]);
    const { due, stale } = samePayeesDue(new Map([["tollco nordia", 5], ["tollco citta sud", 2]]), stored, { merchants, cardPayees: new Set(merchants.keys()) });
    expect(due).toEqual([{ payeeKey: "tollco citta sud", sameAsKey: "tollco nordia" }]);
    expect(stale).toEqual(["tollco nordia"]);
  });

  it("never forgets an owner's decision, whatever others now count under", () => {
    const merchants = new Map([["tollco nordia", "tollco"], ["tollco citta sud", "tollco"]]);
    const counts = new Map([["tollco nordia", 5], ["tollco citta sud", 2]]);
    const owner = (payeeKey: string, sameAsKey: string, same: boolean): SamePayee =>
      ({ payeeKey, payee: payeeKey, sameAsKey, sameAs: sameAsKey, same, source: "you", decidedAt: 1 });
    // The same shape as above, but the owner's: kept, and nothing is asked over it.
    expect(samePayeesDue(counts, new Map([["tollco nordia", owner("tollco nordia", "tollco citta sud", true)]]), { merchants, cardPayees: new Set(counts.keys()) }))
      .toEqual({ due: [], stale: [] });
    // Kept apart by the owner, and now the name others count under.
    expect(samePayeesDue(counts, new Map([["tollco nordia", owner("tollco nordia", "", false)]]), { merchants, cardPayees: new Set(counts.keys()) }).stale).toEqual([]);
  });

  it("reads a merchant name once per card payee of two words or more, and again under a new question", () => {
    const stored = new Map([
      ["wise bruxelles", { payeeKey: "wise bruxelles", payee: "Wise Bruxelles", merchant: "Wise", confidence: 0.9, version: MERCHANT_NAME_VERSION, decidedAt: 1 }],
      ["fuelco townville", { payeeKey: "fuelco townville", payee: "FUELCO TOWNVILLE", merchant: "FUELCO", confidence: 0.9, version: MERCHANT_NAME_VERSION - 1, decidedAt: 1 }],
    ]);
    const payees = [["wise bruxelles", "Wise Bruxelles"], ["fuelco townville", "FUELCO TOWNVILLE"], ["trainline", "Trainline"], ["sea breeze island", "SEA BREEZE ISLAND"]]
      .map(([key, name]) => ({ key: key!, name: name! }));
    expect(merchantNamesDue(payees, stored).map(({ key }) => key)).toEqual(["fuelco townville", "sea breeze island"]);
  });

  it("asks again only when never asked, asked under an older question, or about another payee", () => {
    const counts = new Map([["shop", 5], ["shop rome", 2], ["cafe", 1], ["cafe milano", 9], ["deli", 1], ["deli bari", 1], ["bar", 1], ["bar uno", 1]]);
    const stored = new Map<string, SamePayee>([
      ["shop rome", model("shop rome", "shop", false)],
      ["cafe milano", model("cafe milano", "cafe", false, { version: SAME_PAYEE_VERSION - 1 })],
      ["deli bari", model("deli bari", "del", false)],
      ["bar uno", { payeeKey: "bar uno", payee: "Bar Uno", sameAsKey: "", sameAs: "", same: false, source: "you", decidedAt: 1 }],
    ]);
    expect(samePayeesDue(counts, stored, { cardPayees: new Set(counts.keys()) }).due).toEqual([
      { payeeKey: "cafe milano", sameAsKey: "cafe" },
      { payeeKey: "deli bari", sameAsKey: "deli" },
    ]);
  });

  it("counts a payee under the other only when the decision is sure enough, following chains", () => {
    const decisions = new Map<string, SamePayee>([
      ["a b c", model("a b c", "a b", true)],
      ["a b", model("a b", "a", true)],
      ["x y z", model("x y z", "x y", true, { confidence: 0.55 })],
      // A loop never hangs.
      ["p", model("p", "q", true)],
      ["q", model("q", "p", true)],
    ]);
    expect(new SamePayees(decisions).resolve({ key: "a b c", name: "A B C" })).toEqual({ key: "a", name: "a" });
    expect(new SamePayees(decisions).resolve({ key: "x y z", name: "X Y Z" }).key).toBe("x y z");
    // Every payee in a loop counts under the same one.
    expect(new SamePayees(decisions).resolve({ key: "p", name: "P" }).key).toBe("p");
    expect(new SamePayees(decisions).resolve({ key: "q", name: "Q" }).key).toBe("p");
  });

  it("keeps the owner's merge when the model would make it the other way round", () => {
    const owner: SamePayee = { payeeKey: "tollco", payee: "TOLLCO", sameAsKey: "tollco nordia", sameAs: "TOLLCO NORDIA", same: true, source: "you", decidedAt: 1 };
    const counts = new Map([["tollco nordia", 5], ["tollco", 2]]);
    // The name rule pairs Nordia with Tollco; the owner already says Tollco is Nordia: not asked.
    expect(samePayeesDue(counts, new Map([["tollco", owner]]), { cardPayees: new Set(counts.keys()) }).due).toEqual([]);
    // Asked before this rule and answered "same": the answer is forgotten, and until then the owner's merge stands.
    const looped = new Map<string, SamePayee>([["tollco", owner], ["tollco nordia", model("tollco nordia", "tollco", true)]]);
    expect(samePayeesDue(counts, looped, { cardPayees: new Set(counts.keys()) })).toEqual({ due: [], stale: ["tollco nordia"] });
    expect(new SamePayees(looped).resolve({ key: "tollco", name: "TOLLCO" }).key).toBe("tollco nordia");
    expect(new SamePayees(looped).resolve({ key: "tollco nordia", name: "TOLLCO NORDIA" }).key).toBe("tollco nordia");
  });

  it("follows a chain to its end, however long", () => {
    const keys = ["a", "b", "c", "d", "e", "f", "g", "h"];
    const decisions = new Map<string, SamePayee>(keys.slice(1).map((key, index) => [key, model(key, keys[index]!, true)]));
    expect(new SamePayees(decisions).resolve({ key: "h", name: "H" }).key).toBe("a");
  });

  it("lists the names that count under a payee in the end, never a loop's own head", () => {
    const decisions = new SamePayees(new Map<string, SamePayee>([
      ["a b c", model("a b c", "a b", true)],
      ["a b", model("a b", "a", true)],
      // Too unsure to apply: not an alias.
      ["a x", model("a x", "a", true, { confidence: 0.4 })],
      ["p", model("p", "q", true)],
      ["q", model("q", "p", true)],
    ]));
    expect(decisions.aliasesOf("a").map(({ payeeKey }) => payeeKey)).toEqual(["a b c", "a b"]);
    expect(decisions.aliasesOf("a b")).toEqual([]);
    expect(decisions.aliasesOf("p").map(({ payeeKey }) => payeeKey)).toEqual(["q"]);
    expect([decisions.isMerged("a b"), decisions.isMerged("a"), decisions.isMerged("a x")]).toEqual([true, false, false]);
    // In a loop, the payee both count under is not merged, though its own decision applies.
    const owner: SamePayee = { payeeKey: "a", payee: "A", sameAsKey: "b", sameAs: "B", same: true, source: "you", decidedAt: 1 };
    const looped = new SamePayees(new Map<string, SamePayee>([["a", owner], ["b", model("b", "a", true)]]));
    expect([looped.headOf("a"), looped.isMerged("b"), looped.isMerged("a")]).toEqual(["b", false, true]);
    expect(looped.aliasesOf("b").map(({ payeeKey }) => payeeKey)).toEqual(["a"]);
  });

  it("keeps the merchant names read when one answer in the batch is malformed", async () => {
    const run = vi.fn<DecisionModel["run"]>(async () => Response.json({ answers: {
      payee_0: { choice: "drop_1", probabilities: { drop_1: 0.8 } },
      payee_1: { choice: "drop_1" },
      payee_2: { choice: "drop_9", probabilities: { drop_9: 0.9 } },
      payee_3: { choice: "drop_0", probabilities: {} },
    } }));
    const names = ["Wise Bruxelles", "Fuelco Townville", "Tollco Nordia", "Bar Uno"].map((name) => ({ key: name.toLowerCase(), name }));
    const read = await askMerchantNames(modelWith(run), names);
    expect(read.map(({ payeeKey, merchant, confidence }) => [payeeKey, merchant, confidence])).toEqual([["wise bruxelles", "Wise", 0.8]]);
  });

  it("finds a decision that would loop, however long the chain", () => {
    // B is A and A is D; the owner now says A is B.
    const decisions = new Map<string, SamePayee>([["b", model("b", "a", true)], ["a", model("a", "d", true)]]);
    expect(new SamePayees(decisions).loopsBack("a")).toBe(false);
    expect(new SamePayees(decisions).with(model("a", "b", true)).loopsBack("a")).toBe(true);
    // Not sure enough to apply: no loop.
    expect(new SamePayees(decisions).with(model("b", "a", true, { confidence: 0.4 })).with(model("a", "b", true)).loopsBack("a")).toBe(false);
  });
});

describe("one payee across two banks", () => {
  // Letters only: a trailing word with a digit is dropped from payee names as a reference code.
  const unique = () => Array.from({ length: 6 }, () => String.fromCharCode(97 + Math.floor(Math.random() * 26))).join("");

  /** Go-mobile top-ups at Revolut, then at Intesa, as each bank writes them (by card, unless not). */
  async function movedTopUp({ card: byCard = true } = {}) {
    const tag = unique();
    const revolutName = `Go-mobile.it - Ricarica ${tag}`;
    const intesaField = `GO-MOBILE.IT - RICARICA ${tag.slice(0, 3)} MILANO`;
    const store = new TransactionStore(env.FINANCE_DB as unknown as D1Database, KEY);
    const accounts: AccountSummary[] = [
      { accountId: "rev", institution: "Revolut", country: "IT", currency: "EUR", cashAccountType: "current" },
      { accountId: "isp", institution: "Intesa Sanpaolo", country: "IT", currency: "EUR", cashAccountType: "current" },
    ];
    const card = (accountId: string, date: string, fields: Partial<Transaction>): Transaction =>
      ({ accountId, amount: "5.99", currency: "EUR", direction: "debit", status: "booked", transactionDate: date, ...fields });
    const today = todayIsoDate();
    const monthsAgo = (months: number) => shiftMonths(today, -months);
    const revolut = [4, 3, 2].map((months) => card("rev", monthsAgo(months), { counterparty: revolutName }));
    const intesa = [card("isp", monthsAgo(1), byCard
      ? { description: `PAGAMENTO POS EFFETTUATO IL 01/01/2026 ALLE ORE 16:36 MEDIANTE LA CARTA 4321 XXXX XXXX XX87 PRESSO ${intesaField}` }
      : { counterparty: intesaField })];
    const storage = { rev: `same-rev-${tag}`, isp: `same-isp-${tag}` };
    await store.save(storage.rev, { dateFrom: "2025-01-01", dateTo: today }, revolut, { complete: true, now: Date.now() });
    await store.save(storage.isp, { dateFrom: "2025-01-01", dateTo: today }, intesa, { complete: true, now: Date.now() });
    await store.saveDirectory({
      accounts: accounts.map((account) => ({ provider: "enable_banking" as const, storageId: storage[account.accountId as "rev" | "isp"], account })),
      connections: [], savedAt: Date.now(),
    });
    const intesaKey = payeeOf(intesa[0]!).key;
    return { store, today, revolutKey: key(revolutName), intesaKey, range: { dateFrom: monthsAgo(6), dateTo: today } };
  }

  it("asks Clef about the pair before categories, then counts the bank's other name under one payee", async () => {
    const { store, today, revolutKey, intesaKey, range } = await movedTopUp();
    expect(intesaKey).not.toBe(revolutKey);

    const before = await storedData(store).analyzed(range);
    // Moved to another bank, the top-up looks stopped at one and new at the other.
    expect(findRecurring(before.analyzed, today).map(({ payeeKey }) => payeeKey)).toEqual([revolutKey]);

    const questions: unknown[] = [];
    const run = vi.fn<DecisionModel["run"]>(async (_model, input) => {
      const { questions: asked, state } = input as { questions: Record<string, unknown>; state: { first?: { payee: string } } };
      questions.push(Object.keys(asked)[0]);
      if ("payee_0" in asked) return Response.json({ answers: merchantNamesCut(asked) });
      // Leaning on the order, as Clef does: surer with the shorter name first.
      const shorterFirst = state.first?.payee.startsWith("Go-mobile") === true;
      const pSame = shorterFirst ? 0.9 : 0.5;
      const answers = "same" in asked
        ? { same: { choice: pSame > 0.5 ? "same" : "different", probabilities: { same: pSame, different: 1 - pSame } } }
        : { category: { choice: "bills", confidence: 0.9, probabilities: { bills: 0.9 } } };
      return Response.json({ answers }, { headers: { "cf-aig-log-id": shorterFirst ? "log-first" : "log-swapped" } });
    });
    const ai = modelWith(run);

    const result = await categorisePayees(store, ai);
    expect(result.samePayees).toEqual({ due: 1, decided: 1, same: 1, failed: 0, skipped: 0 });
    // Merchant names, then the same-payee question in both orders; the Intesa name is then not given a category of its own.
    expect(questions).toEqual(["payee_0", "same", "same", "category"]);
    expect(result).toMatchObject({ due: 1, decided: 1 });
    // The two orders averaged, with the first order's log.
    expect((await store.view({ samePayees: true })).samePayees?.get(intesaKey))
      .toMatchObject({ same: true, confidence: 0.7, logId: "log-first" });

    const after = await storedData(store).analyzed(range);
    const recurring = findRecurring(after.analyzed, today);
    expect(recurring).toHaveLength(1);
    expect(recurring[0]).toMatchObject({ payeeKey: revolutKey, occurrences: 4, status: "active" });
    expect(recurring[0]!.accountIds.sort()).toEqual(["isp", "rev"]);

    // Asked once: the next run has nothing to ask.
    run.mockClear();
    expect((await categorisePayees(store, ai)).samePayees.due).toBe(0);
  });

  it("keeps the pair apart when Clef is unsure", async () => {
    const { store, today, intesaKey, range } = await movedTopUp();
    const run = vi.fn<DecisionModel["run"]>(async (_model, input) => {
      const asked = (input as { questions: Record<string, unknown> }).questions;
      if ("payee_0" in asked) return Response.json({ answers: merchantNamesCut(asked) });
      const answers = "same" in asked
        ? { same: { choice: "same", probabilities: { same: 0.55, different: 0.45 } } }
        : { category: { choice: "bills", confidence: 0.9, probabilities: { bills: 0.9 } } };
      return Response.json({ answers });
    });
    const ai = modelWith(run);
    const result = await categorisePayees(store, ai);
    expect(result.samePayees).toMatchObject({ decided: 1, same: 0 });
    // Not sure enough: the Intesa name gets its own category, and is not asked about again.
    expect(result.decided).toBe(2);
    expect((await store.view({ samePayees: true })).samePayees?.get(intesaKey)).toMatchObject({ same: true, confidence: 0.55 });
    expect(findRecurring((await storedData(store).analyzed(range)).analyzed, today)).toHaveLength(1);
  });

  it("finds one shop in two towns through its merchant name, read without the town", async () => {
    const tag = unique();
    const store = new TransactionStore(env.FINANCE_DB as unknown as D1Database, KEY);
    const today = todayIsoDate();
    const pos = (town: string, day: string): Transaction => ({
      accountId: "isp", amount: "9.00", currency: "EUR", direction: "debit", status: "booked", transactionDate: `${today.slice(0, 8)}${day}`,
      description: `PAGAMENTO POS EFFETTUATO IL 01/01/2026 ALLE ORE 12:00 MEDIANTE LA CARTA 4321 XXXX XXXX XX87 PRESSO PIZZERIA ${tag} ${town}`,
    });
    const storageId = `merchant-${tag}`;
    await store.save(storageId, { dateFrom: "2025-01-01", dateTo: today }, [pos("TOWNVILLE", "01"), pos("TOWNVILLE", "02"), pos("MILANO", "03")], { complete: true, now: Date.now() });
    await store.saveDirectory({
      accounts: [{ provider: "enable_banking", storageId, account: { accountId: "isp", institution: "Intesa Sanpaolo", country: "IT", currency: "EUR", cashAccountType: "current" } }],
      connections: [], savedAt: Date.now(),
    });
    const pairs: unknown[] = [];
    const run = vi.fn<DecisionModel["run"]>(async (_model, input) => {
      const { questions: asked, state } = input as { questions: Record<string, { criteria: Record<string, string> }>; state: { first: { payee: string }; second: { payee: string } } };
      // Every name loses its last word, the town.
      if ("payee_0" in asked) return Response.json({ answers: merchantNamesCut(asked, 1) });
      if ("same" in asked) {
        pairs.push([state.first.payee, state.second.payee].sort());
        return Response.json({ answers: { same: { choice: "same", probabilities: { same: 0.8 } } } });
      }
      return Response.json({ answers: { category: { choice: "eating_out", confidence: 0.9, probabilities: { eating_out: 0.9 } } } });
    });
    const ai = modelWith(run);
    const result = await categorisePayees(store, ai);
    expect(result.merchantNames).toEqual({ due: 2, read: 2, failed: 0, skipped: 0 });
    expect(result.samePayees).toMatchObject({ due: 1, same: 1 });
    expect(pairs[0]).toEqual([`PIZZERIA ${tag} MILANO`, `PIZZERIA ${tag} TOWNVILLE`].sort());
    // Read once: the next run asks nothing about names.
    expect((await categorisePayees(store, ai)).merchantNames.due).toBe(0);
    // Sealed: the names are nowhere in the table.
    const raw = await env.FINANCE_DB.prepare("SELECT sealed FROM merchant_names").all();
    expect(JSON.stringify(raw.results)).not.toContain(tag);
  });

  it("asks a merged pair again under a new question", async () => {
    const { store, revolutKey, intesaKey } = await movedTopUp();
    await store.saveSamePayees([{ ...model(intesaKey, revolutKey, true), version: SAME_PAYEE_VERSION - 1 }]);
    const run = vi.fn<DecisionModel["run"]>(async (_model, input) => {
      const asked = (input as { questions: Record<string, unknown> }).questions;
      if ("payee_0" in asked) return Response.json({ answers: merchantNamesCut(asked) });
      const answers = "same" in asked
        ? { same: { choice: "same", probabilities: { same: 0.9, different: 0.1 } } }
        : { category: { choice: "bills", confidence: 0.9, probabilities: { bills: 0.9 } } };
      return Response.json({ answers });
    });
    const result = await categorisePayees(store, modelWith(run));
    expect(result.samePayees).toMatchObject({ due: 1, decided: 1, same: 1 });
    expect((await store.view({ samePayees: true })).samePayees?.get(intesaKey)).toMatchObject({ version: SAME_PAYEE_VERSION });
  });

  it("stores nothing for an answer without a probability, and asks again", async () => {
    const { store, intesaKey } = await movedTopUp();
    const run = vi.fn<DecisionModel["run"]>(async (_model, input) => {
      const asked = (input as { questions: Record<string, unknown> }).questions;
      if ("payee_0" in asked) return Response.json({ answers: merchantNamesCut(asked) });
      const answers = "same" in asked
        ? { same: { choice: "same", probabilities: { different: 0.1 } } }
        : { category: { choice: "bills", confidence: 0.9, probabilities: { bills: 0.9 } } };
      return Response.json({ answers });
    });
    const result = await categorisePayees(store, modelWith(run));
    expect(result.samePayees).toMatchObject({ due: 1, decided: 0, failed: 1 });
    expect((await store.view({ samePayees: true })).samePayees?.has(intesaKey)).toBe(false);
  });

  it("keeps the merchant names Clef answered, and asks again about the rest", async () => {
    const { store } = await movedTopUp();
    // Clef leaves the one card payee unanswered.
    const run = vi.fn<DecisionModel["run"]>(async (_model, input) => {
      const asked = (input as { questions: Record<string, unknown> }).questions;
      if ("payee_0" in asked) return Response.json({ answers: {} });
      return Response.json({ answers: { category: { choice: "bills", confidence: 0.9, probabilities: { bills: 0.9 } } } });
    });
    const first = await categorisePayees(store, modelWith(run));
    expect(first.merchantNames).toEqual({ due: 1, read: 0, failed: 1, skipped: 0 });
    // The run goes on to the categories.
    expect(first.decided).toBeGreaterThan(0);
    expect((await categorisePayees(store, modelWith(run))).merchantNames.due).toBe(1);
  });

  it("stops the run when the gateway refuses the merchant-name call", async () => {
    const { store } = await movedTopUp();
    const run = vi.fn<DecisionModel["run"]>(async () => Response.json({ errors: [{ code: 2052 }] }, { status: 402 }));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const result = await categorisePayees(store, modelWith(run));
    warn.mockRestore();
    expect(run).toHaveBeenCalledTimes(1);
    expect(result.merchantNames).toMatchObject({ due: 1, failed: 1 });
    expect(result).toMatchObject({ decided: 0, skipped: result.due });
  });

  it("does not forget an owner's decision made after the run read the decisions", async () => {
    const store = new TransactionStore(env.FINANCE_DB as unknown as D1Database, KEY);
    const key = `owner later ${unique()}`;
    await store.saveSamePayees([{ payeeKey: key, payee: key, sameAsKey: "", sameAs: "", same: false, source: "you", decidedAt: 2_000 }]);
    await store.removeSamePayees([key], 1_000);
    expect((await store.view({ samePayees: true })).samePayees?.get(key)).toMatchObject({ source: "you" });
    await store.removeSamePayees([key], 3_000);
    expect((await store.view({ samePayees: true })).samePayees?.has(key)).toBe(false);
  });

  it("does not ask about a pair where neither name was paid by card", async () => {
    const { store } = await movedTopUp({ card: false });
    const run = vi.fn<DecisionModel["run"]>(async () =>
      Response.json({ answers: { category: { choice: "bills", confidence: 0.9, probabilities: { bills: 0.9 } } } }));
    const ai = modelWith(run);
    const result = await categorisePayees(store, ai);
    expect(result.samePayees.due).toBe(0);
    expect(result.decided).toBe(2);
  });
});

function model(payeeKey: string, sameAsKey: string, same: boolean, extra: Partial<ModelSamePayee> = {}): ModelSamePayee {
  return {
    payeeKey, payee: payeeKey, sameAsKey, sameAs: sameAsKey, same, source: "model",
    confidence: same ? 0.9 : 0.2, version: SAME_PAYEE_VERSION, decidedAt: 1, ...extra,
  };
}

