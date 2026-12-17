import { describe, expect, it } from "vitest";
import { breakDown, MAX_BREAKDOWN_TRANSACTIONS, MAX_TRANSACTIONS_PER_GROUP, transactionBudget } from "../src/analysis/breakdown";
import { NO_DECISIONS, type CategoryDecisions, type SpendingCategory } from "../src/analysis/categories";
import { summarizeCashFlow } from "../src/analysis/cash-flow";
import { analyzeTransactions } from "../src/analysis/classify";
import { payeeKey, payeeOf } from "../src/analysis/payee";
import { comparisonRange, periodsIn, shiftMonths } from "../src/analysis/periods";
import { findRecurring, projectUpcoming } from "../src/analysis/recurring";
import { reviewActivity } from "../src/analysis/review";
import type { AccountSummary, Transaction } from "../src/finance";
import { coverageOf, newestFirst } from "../src/operations/common";
import type { StoredHistory } from "../src/store/stored-reads";

const account = (accountId: string, overrides: Partial<AccountSummary> = {}): AccountSummary => ({
  accountId, institution: "Example Bank", country: "IT", currency: "EUR", cashAccountType: "current", ...overrides,
});

let sequence = 0;
const tx = (
  amount: string,
  date: string,
  overrides: Partial<Transaction> = {},
): Transaction => ({
  accountId: "a1",
  amount: amount.replace("-", ""),
  currency: "EUR",
  direction: amount.startsWith("-") ? "debit" : "credit",
  status: "booked",
  transactionDate: date,
  reference: `ref-${(sequence += 1)}`,
  ...overrides,
});

const analyze = (transactions: Transaction[], accounts = [account("a1"), account("a2")]) =>
  analyzeTransactions(transactions, accounts).analyzed;

describe("payeeOf", () => {
  it.each([
    [{ description: "PAGAMENTO POS EFFETTUATO IL 15/11/2026 ALLE ORE 09:17 MEDIANTE LA CARTA 1234 XXXX XXXX XX56 PRESSO SUPERMERCATO ESEMPIO" }, "SUPERMERCATO ESEMPIO"],
    [{ description: "PAGAM. TRAMITE POS BAR ESEMPIO VIA ROMA26/10-09:27 - Carta n.1234 XXXX XXXX XX56ABI : 01234" }, "BAR ESEMPIO VIA ROMA"],
    [{ description: "PAGAM. TRAMITE POS Pagamento su POS PANE & PANE 1 15/11-16:03 - Carta n.1234 XXXX XXXX XX56" }, "PANE & PANE"],
    [{ description: "ADDEBITO BON IST 0000000000000002 Bonifico da Voi disposto a favore di: Mario Rossi" }, "Mario Rossi"],
    [{ description: "ACCR. BEU COD.DISP.: 0000000000000003 Bonifico a Vostro favore disposto da: MITT.: PayPal Euro" }, "PayPal Euro"],
    [{ counterparty: "Google Cloud Ab12cd" }, "Google Cloud"],
    [{ counterparty: "Searchco 1a2b3c4d5e6f" }, "Searchco"],
    [{ counterparty: "AMAZON* 1AB23CD45" }, "AMAZON"],
    [{ counterparty: "Taxco* Taxco" }, "Taxco"],
    [{ counterparty: "1pPhone" }, "1pPhone"],
    [{ description: "SQSP* DOMAIN#123456789 NEW YORK" }, "SQSP DOMAIN NEW YORK"],
    // The shop, not the card terminal it was paid at; a terminal's name alone stays a name.
    [{ counterparty: "Zettle_*fox And Hound" }, "Fox And Hound"],
    [{ counterparty: "SQ *ROSE & CROWN" }, "ROSE & CROWN"],
    [{ counterparty: "SumUp *jane Ann" }, "Jane Ann"],
    [{ counterparty: "CCV*Het Hoekje B." }, "Het Hoekje B"],
    [{ counterparty: "SumUp" }, "SumUp"],
    [{ counterparty: "ExampleairQXZ42K", description: "Exampleair" }, "Exampleair"],
    [{ counterparty: "Casello Citta Sud -", description: "Casellocitta Sud" }, "Casello Citta Sud"],
  ])("reads %o as %s", (transaction, name) => {
    expect(payeeOf(transaction).name).toBe(name);
  });

  it("gives one key to one merchant however the bank writes it", () => {
    expect(payeeOf({ counterparty: "Marks & Spencer" }).key).toBe(payeeOf({ counterparty: "MARKS&SPENCER PLC" }).key);
    expect(payeeOf({ counterparty: "Google Cloud Wf7jwn" }).key).toBe(payeeOf({ counterparty: "Google Cloud T2vxw8" }).key);
    expect(payeeOf({ counterparty: "LAGENCY S.R.L." }).key).toBe("lagency");
    expect(payeeKey("Supermercato Esempio")).toBe(payeeOf({ description: "… PRESSO SUPERMERCATO ESEMPIO" }).key);
    expect(payeeOf({ counterparty: "Café de Flore" }).key).toBe(payeeOf({ counterparty: "CAFE DE FLORE" }).key);
    expect(payeeOf({ counterparty: "Beispiel Handel GmbH" }).key).toBe("beispiel handel");
    expect(payeeOf({ counterparty: "Ejemplo Comercio S.L." }).key).toBe("ejemplo comercio");
  });

  it("keeps names in other scripts instead of dropping them", () => {
    expect(payeeOf({ counterparty: "ΚΑΦΕ ΠΑΡΑΔΕΙΓΜΑ" })).toEqual({ key: "καφε παραδειγμα", name: "ΚΑΦΕ ΠΑΡΑΔΕΙΓΜΑ" });
    expect(payeeOf({ counterparty: "Пример ООД" }).key).toBe("пример оод");
  });

  it("reports an unknown payee rather than an empty one", () => {
    expect(payeeOf({})).toEqual({ key: "unknown", name: "Unknown" });
    expect(payeeOf({ description: "***" })).toEqual({ key: "unknown", name: "Unknown" });
  });
});

describe("analyzeTransactions", () => {
  it("matches a transfer between two connected accounts", () => {
    const items = analyze([
      tx("-500.00", "2026-11-15", { counterparty: "Instant savings", description: "Transfer into Easy Saver" }),
      tx("500.00", "2026-11-16", { accountId: "a2" }),
      tx("500.00", "2026-11-16", { counterparty: "Someone Else" }),
    ]);
    expect(items.map(({ kind }) => kind)).toEqual(["internal_transfer", "internal_transfer", "income"]);
  });

  it("does not match a transfer within one account or far apart", () => {
    const items = analyze([
      tx("-40.00", "2026-11-01", { counterparty: "Shop" }),
      tx("40.00", "2026-11-02", { counterparty: "Friend" }),
      tx("40.00", "2026-11-20", { accountId: "a2", counterparty: "Other friend" }),
    ]);
    expect(items.map(({ kind }) => kind)).toEqual(["spending", "income", "income"]);
  });

  it("recognizes the account holder and the bank's own pocket wording", () => {
    const items = analyze([
      tx("2000.00", "2026-10-29", { counterparty: "Jane Example", description: "Sent from Revolut" }),
      tx("-1200.00", "2026-11-03", { description: "To GBP Personal" }),
      tx("-700.00", "2026-11-04", { description: "To Pro Savings" }),
      tx("-30.00", "2026-11-05", { description: "To Mario", counterparty: "Mario" }),
    ], [account("a1", { name: "Jane Example" })]);
    expect(items.map(({ kind }) => kind)).toEqual(["internal_transfer", "internal_transfer", "internal_transfer", "spending"]);
  });

  it("recognizes the holder and joint accounts by exact name only", () => {
    const items = analyze([
      tx("320.00", "2026-10-14", { description: "Bonifico a Vostro favore disposto da: MITT.: EXAMPL" }),
      tx("-100.00", "2026-11-14", { counterparty: "Jane Example & Sam Other", currency: "GBP" }),
      tx("-40.00", "2026-11-15", { counterparty: "Jane Example Consulting" }),
      tx("-15.00", "2026-11-16", { counterparty: "Sam Other" }),
    ], [account("a1", { name: "Jane Example" })]);
    expect(items.map(({ kind, kindReason }) => [kind, kindReason])).toEqual([
      // A truncated name is not proof that the money came from the holder.
      ["income", "money received from someone else"],
      ["internal_transfer", "the other party is a joint account in your name and someone else's"],
      ["spending", "money paid to someone else"],
      ["spending", "money paid to someone else"],
    ]);
  });

  describe("the two sides of a move between your accounts", () => {
    const intesa = account("a1", { institution: "Intesa Sanpaolo" });
    const revolut = account("a2", { institution: "Revolut", name: "Jane Example" });
    const starling = account("a3", { institution: "Starling" });
    const linked = (items: ReturnType<typeof analyze>) =>
      items.filter(({ transferWith }) => transferWith !== undefined)
        .map(({ transaction, transferWith }) => [transaction.reference, transferWith!.transaction.reference]);

    it("never pairs someone else by name, a refund or cash, whatever the amounts", () => {
      const items = analyze([
        tx("-99.00", "2026-09-21", { accountId: "a2", counterparty: "Apple.com/it", bankTransactionCode: "CARD_PAYMENT" }),
        tx("99.00", "2026-09-23", { description: "ACCR. BEU Bonifico a Vostro favore disposto da: MITT.: PAYPAL EUROPE" }),
        tx("-30.00", "2026-10-01", { accountId: "a2", counterparty: "Shop" }),
        tx("30.00", "2026-10-02", { bankTransactionCode: "CARD_REFUND" }),
        tx("-100.00", "2026-07-01", { description: "PREL. SPORT. AUT CON CARTA 1234" }),
        tx("100.00", "2026-07-02", { accountId: "a2", description: "Top-Up by *1234" }),
      ], [intesa, revolut]);
      // By date: the cash in July, Apple and PayPal in September, the shop and its refund in October.
      expect(items.map(({ kind }) => kind)).toEqual(["cash_withdrawal", "income", "spending", "income", "spending", "refund"]);
      expect(linked(items)).toEqual([]);
    });

    it("does not pair two records that name no one", () => {
      // A tax payment and a friend's transfer can share an amount by chance.
      const items = analyze([
        tx("-120.00", "2026-10-01", { description: "PAGAMENTO DELEGHE F24" }),
        tx("120.00", "2026-10-01", { accountId: "a2", description: "Top-Up by *1234" }),
      ], [intesa, revolut]);
      expect(items.map(({ kind }) => kind)).toEqual(["spending", "income"]);
    });

    it("pairs a hint of the owner only with the other side", () => {
      const items = analyze([
        // A bank cutting the owner's name, and a card top-up paid to the owner's other bank.
        tx("-850.00", "2026-01-03", { description: "Bonifico da Voi disposto a favore di: JANE", reference: "cut" }),
        tx("850.00", "2026-01-03", { accountId: "a2", counterparty: "EXAMPLE JANE", reference: "reversed" }),
        tx("-150.00", "2026-01-04", { description: "PAGAMENTO POS MEDIANTE LA CARTA 1234 XXXX XXXX XX56 PRESSO REVOLUT", reference: "pos" }),
        tx("150.00", "2026-01-04", { accountId: "a2", description: "Top-Up by *1234", reference: "top-up" }),
        // The same hints with nothing on the other side.
        tx("-60.00", "2026-02-01", { description: "Bonifico da Voi disposto a favore di: JANE" }),
        tx("-20.00", "2026-02-02", { description: "PAGAMENTO POS MEDIANTE LA CARTA 1234 XXXX XXXX XX56 PRESSO REVOLUT" }),
      ], [intesa, revolut]);
      expect(items.map(({ kind }) => kind)).toEqual([
        "internal_transfer", "internal_transfer", "internal_transfer", "internal_transfer", "spending", "spending",
      ]);
      expect(linked(items)).toEqual([["cut", "reversed"], ["reversed", "cut"], ["pos", "top-up"], ["top-up", "pos"]]);
      expect(items[2]!.kindReason).toBe("it arrives in your Revolut account: the other side of a move between your accounts");
    });

    it("links the side that names the owner when two credits match", () => {
      const joint = account("a3", { institution: "Revolut" });
      const items = analyze([
        tx("-100.00", "2026-11-27", { accountId: "a2", counterparty: "Jane Example & Sam Other", reference: "to joint" }),
        tx("100.00", "2026-11-27", { accountId: "a3", counterparty: "Sam Other", reference: "from sam" }),
        tx("100.00", "2026-11-27", { accountId: "a3", counterparty: "Jane Example", reference: "from jane" }),
      ], [intesa, revolut, joint]);
      expect(items.map(({ kind }) => kind)).toEqual(["internal_transfer", "income", "internal_transfer"]);
      expect(linked(items)).toEqual([["to joint", "from jane"], ["from jane", "to joint"]]);
    });

    it("keeps a bank's own-money wording within that bank and its day", () => {
      const pro = account("a3", { institution: "Revolut", name: "Jane Example" });
      const items = analyze([
        tx("-20.00", "2026-08-14", { accountId: "a3", description: "To EUR Personal", reference: "out" }),
        tx("20.00", "2026-08-14", { accountId: "a2", description: "To EUR Personal", reference: "in" }),
        // Into a savings pocket that is not connected, and days later out of it: two moves.
        tx("-50.00", "2026-08-27", { accountId: "a3", description: "To Pro Savings" }),
        tx("50.00", "2026-08-31", { accountId: "a2", description: "From Pro Savings" }),
        // From the pocket, not from the other bank.
        tx("-70.00", "2026-09-01", { description: "Bonifico da Voi disposto a favore di: Jane Example" }),
        tx("70.00", "2026-09-01", { accountId: "a2", description: "From Pro Savings" }),
      ], [intesa, revolut, pro]);
      expect(items.every(({ kind }) => kind === "internal_transfer")).toBe(true);
      expect(linked(items)).toEqual([["out", "in"], ["in", "out"]]);
    });

    it("links a transfer to another bank that lost a fee, and a currency exchange by its reference", () => {
      const pounds = account("a4", { institution: "Revolut", currency: "GBP", name: "Jane Example" });
      const items = analyze([
        tx("-7343.00", "2026-11-15", { accountId: "a2", description: "Exchanged to GBP", reference: "x1" }),
        tx("6097.08", "2026-11-15", { accountId: "a4", currency: "GBP", description: "Exchanged to GBP", reference: "x1" }),
        tx("-4000.27", "2026-11-15", { accountId: "a4", currency: "GBP", counterparty: "Jane Example", reference: "sent" }),
        tx("4000.00", "2026-11-15", { accountId: "a3", currency: "GBP", counterparty: "Jane Example", reference: "received" }),
        // Short by more than a fee: someone else's money, by chance near the amount.
        tx("-500.00", "2026-11-20", { accountId: "a4", currency: "GBP", counterparty: "Jane Example", reference: "sent 2" }),
        tx("450.00", "2026-11-20", { accountId: "a3", currency: "GBP", counterparty: "Jane Example", reference: "received 2" }),
      ], [intesa, revolut, starling, pounds]);
      expect(linked(items)).toEqual([
        ["x1", "x1"], ["x1", "x1"], ["sent", "received"], ["received", "sent"],
      ]);
    });

    it("pairs the same way whatever order the records come in", () => {
      const other = account("a3", { institution: "Starling" });
      const records = [
        tx("-60.00", "2026-03-06", { description: "Bonifico da Voi disposto a favore di: JANE", reference: "out" }),
        // Two equal credits, each as good a match as the other.
        tx("60.00", "2026-03-06", { accountId: "a2", description: "Top-Up by *1234", reference: "revolut" }),
        tx("60.00", "2026-03-06", { accountId: "a3", description: "Faster payment", reference: "starling" }),
      ];
      const pairs = (order: Transaction[]) => linked(analyze(order, [intesa, revolut, other])).sort((left, right) => left[0]!.localeCompare(right[0]!));
      expect(pairs(records)).toEqual([["out", "revolut"], ["revolut", "out"]]);
      expect(pairs([...records].reverse())).toEqual([["out", "revolut"], ["revolut", "out"]]);
    });

    it("never pairs money the bank calls cashback", () => {
      const items = analyzeTransactions([
        tx("-0.95", "2026-01-04", { description: "PAGAMENTO POS MEDIANTE LA CARTA 1234 XXXX XXXX XX56 PRESSO REVOLUT" }),
        tx("0.95", "2026-01-04", { accountId: "a2", description: "Pro Cashback from plan" }),
      ], [intesa, revolut]).analyzed;
      expect(linked(items)).toEqual([]);
      expect(items[1]).toMatchObject({ kind: "refund", category: "money_back", categorySource: "kind" });
    });

    it("leaves a side alone when the owner gave its payee another category in that side's list", () => {
      // Money in: its income category, never its spending one.
      const categories = new Map([["top up by", { payeeKey: "top up by", category: "people" as const, source: "you" as const, decidedAt: 0 }]]);
      const items = analyzeTransactions([
        tx("-150.00", "2026-01-04", { description: "PAGAMENTO POS MEDIANTE LA CARTA 1234 XXXX XXXX XX56 PRESSO REVOLUT" }),
        tx("150.00", "2026-01-04", { accountId: "a2", description: "Top-Up by *1234" }),
      ], [intesa, revolut], { out: new Map(), in: categories }).analyzed;
      expect(items.map(({ kind }) => kind)).toEqual(["spending", "income"]);
      expect(linked(items)).toEqual([]);
    });

    it("pairs a transfer between two accounts at one bank over a weekend, but not its pockets", () => {
      const savings = account("a3", { institution: "Intesa Sanpaolo" });
      const items = analyze([
        // Sent on a Friday, booked on the Monday.
        tx("-300.00", "2026-05-08", { description: "Bonifico da Voi disposto a favore di: Jane Example", reference: "friday" }),
        tx("300.00", "2026-05-11", { accountId: "a3", reference: "monday" }),
      ], [account("a1", { institution: "Intesa Sanpaolo", name: "Jane Example" }), savings]);
      expect(linked(items)).toEqual([["friday", "monday"], ["monday", "friday"]]);
    });

    it("never pairs by an empty reference", () => {
      const pounds = account("a4", { institution: "Revolut", currency: "GBP", name: "Jane Example" });
      const items = analyze([
        tx("-7.00", "2026-11-15", { accountId: "a2", description: "Exchanged to GBP", reference: " " }),
        tx("6.00", "2026-11-15", { accountId: "a4", currency: "GBP", description: "Exchanged to GBP", reference: " " }),
      ], [intesa, revolut, pounds]);
      expect(linked(items)).toEqual([]);
    });

    it("reads a card payment as one, even when its shop's name says ATM", () => {
      const items = analyze([
        tx("-4.40", "2026-08-07", { counterparty: "Cless Ticket Atm Milano", bankTransactionCode: "CARD_PAYMENT" }),
        tx("-10.00", "2026-08-08", { description: "Cash at Example Street 12", bankTransactionCode: "ATM" }),
      ]);
      expect(items.map(({ kind }) => kind)).toEqual(["spending", "cash_withdrawal"]);
    });
  });

  it.each([
    ["Exchanged to GBP", "-7343.00", "internal_transfer"],
    ["To EUR Personal", "-20.00", "internal_transfer"],
    ["Transfer into Easy Saver", "-500.00", "internal_transfer"],
    ["To Mario", "-30.00", "spending"],
    ["Transfer to Mario Rossi", "-30.00", "spending"],
  ])("reads the bank's own-money wording %s as %s", (description, amount, kind) => {
    expect(analyze([tx(amount, "2026-11-01", { description })])[0]!.kind).toBe(kind);
  });

  it("labels fees, cash, refunds and bank rewards", () => {
    const items = analyze([
      tx("-25.00", "2026-11-01", { counterparty: "Shop" }),
      tx("-2.00", "2026-11-02", { description: "Commissioni bonifico" }),
      tx("-50.00", "2026-11-03", { description: "Prelievo ATM" }),
      tx("-10.00", "2026-11-03", { counterparty: "Cash at Calle Mayor" }),
      tx("10.00", "2026-11-04", { counterparty: "Shop" }),
      // Cashback is money back on spending, never income.
      tx("0.98", "2026-11-05", { description: "Pro Cashback from plan" }),
    ]);
    expect(items.map(({ kind }) => kind)).toEqual(["spending", "fee", "cash_withdrawal", "cash_withdrawal", "refund", "refund"]);
    // Cashback by wording, not by a rule no category could undo: its payee's income list decides it.
    expect(items[5]).toMatchObject({ ruleKind: "income", category: "money_back", categorySource: "kind", categoryList: "in" });
  });

  it("counts a card refund naming the cardholder under the shop it gives back a payment of", () => {
    const accounts = [account("a1", { name: "Jane Example" }), account("a2", { name: "Jane Example" })];
    const items = analyzeTransactions([
      tx("-22.76", "2026-11-13", { counterparty: "Newshop.com" }),
      tx("22.76", "2026-11-15", { counterparty: "JANE EXAMPLE", description: "Refund from newshop.com", bankTransactionCode: "CARD_REFUND" }),
      // In part: a refund still, but no payment to tell the shop by.
      tx("-5.00", "2026-11-13", { counterparty: "Taxi" }),
      tx("0.13", "2026-11-14", { counterparty: "JANE EXAMPLE", description: "Refund from taxi", bankTransactionCode: "CARD_REFUND" }),
      // Called a refund, but money between the owner's own accounts.
      tx("-40.00", "2026-11-16", { accountId: "a2", counterparty: "Jane Example" }),
      tx("40.00", "2026-11-16", { counterparty: "Jane Example", description: "Refund for the deposit" }),
    ], accounts).analyzed;
    expect(items.map(({ kind, payee, refunded }) => [kind, payee.key, refunded ?? false])).toEqual([
      ["spending", "newshop com", true],
      ["spending", "taxi", false],
      // Its description names the shop, so it counts under it even unmatched.
      ["refund", "taxi", false],
      ["refund", "newshop com", false],
      ["internal_transfer", "jane example", false],
      ["internal_transfer", "jane example", false],
    ]);
  });

  it("reads the shop from a refund naming the cardholder, and matches it in any account", () => {
    const accounts = [account("a1", { name: "Jane Example" }), account("a2", { name: "Jane Example" })];
    const items = analyzeTransactions([
      // Paid from one account, refunded to another of the same bank.
      tx("-292.46", "2026-10-29", { accountId: "a2", counterparty: "Example-plugin.com", bankTransactionCode: "CARD_PAYMENT" }),
      tx("292.46", "2026-10-30", { counterparty: "JANE EXAMPLE", description: "Refund from example-plugin.com", bankTransactionCode: "CARD_REFUND" }),
    ], accounts).analyzed;
    expect(items.map(({ kind, payee, refunded }) => [kind, payee.key, refunded ?? false])).toEqual([
      ["spending", "example plugin com", true],
      ["refund", "example plugin com", false],
    ]);
  });

  it("keeps money from the owner's own name a transfer when only its description says refund", () => {
    const accounts = [account("a1", { name: "Jane Example" })];
    const items = analyzeTransactions([
      tx("-50.00", "2026-11-02", { counterparty: "Supermarket" }),
      // From an account of the owner's that is not connected: nothing to pair it with.
      tx("50.00", "2026-11-10", { counterparty: "Jane Example", description: "Rimborso spese", bankTransactionCode: "TRANSFER" }),
      tx("50.00", "2026-11-11", { counterparty: "Jane Example & Sam Other", description: "Rimborso cena" }),
      // Card refund wording, but the bank says transfer: the owner's own reference, not a shop.
      tx("40.00", "2026-11-12", { counterparty: "Jane Example", description: "Refund from dinner", bankTransactionCode: "TRANSFER" }),
    ], accounts).analyzed;
    expect(items.map(({ kind, payee, refunded }) => [kind, payee.key, refunded ?? false])).toEqual([
      ["spending", "supermarket", false],
      ["internal_transfer", "jane example", false],
      ["internal_transfer", "jane example sam other", false],
      ["internal_transfer", "jane example", false],
    ]);
  });

  it("matches a card refund in the holder's name in its own account when its shop is spelled differently", () => {
    const accounts = [account("a1", { name: "Jane Example" })];
    const items = analyzeTransactions([
      tx("-25.00", "2026-11-02", { counterparty: "Amazon", bankTransactionCode: "CARD_PAYMENT" }),
      tx("25.00", "2026-11-09", { counterparty: "Jane Example", description: "Refund from Amazon.de", bankTransactionCode: "CARD_REFUND" }),
    ], accounts).analyzed;
    expect(items.map(({ kind, payee, refunded }) => [kind, payee.key, refunded ?? false])).toEqual([
      ["spending", "amazon", true],
      ["refund", "amazon", false],
    ]);
    expect(items[1]!.kindReason).toContain("gives back a payment to Amazon");
  });

  it("matches a refund naming no shop only in its own account", () => {
    const accounts = [account("a1", { name: "Jane Example" }), account("a2")];
    const items = analyzeTransactions([
      // Further apart than a transfer's two sides, so neither pair is one.
      tx("-22.76", "2026-11-01", { accountId: "a2", counterparty: "Othershop" }),
      tx("22.76", "2026-11-15", { counterparty: "JANE EXAMPLE", bankTransactionCode: "CARD_REFUND" }),
      tx("-9.00", "2026-11-01", { accountId: "a2", counterparty: "Kiosk" }),
      // No name at all: only the bank's code says refund.
      tx("9.00", "2026-11-15", { bankTransactionCode: "CARD_REFUND" }),
    ], accounts).analyzed;
    expect(items.map(({ kind, payee, refunded }) => [kind, payee.key, refunded ?? false])).toEqual([
      ["spending", "othershop", false],
      ["spending", "kiosk", false],
      ["refund", "jane example", false],
      ["refund", "unknown", false],
    ]);
  });

  it("matches a refund only to a payment of its amount and currency, in the 90 days before", () => {
    const items = analyze([
      tx("-30.00", "2026-01-01", { counterparty: "Shop" }),
      tx("-30.00", "2026-06-01", { counterparty: "Shop", currency: "GBP" }),
      tx("-30.00", "2026-06-20", { counterparty: "Shop" }),
      // 91 days after the first: too late for it.
      tx("30.00", "2026-04-02", { counterparty: "Shop", description: "Refund" }),
      // Before the payment of 20 June, and in another currency than the one of 1 June.
      tx("30.00", "2026-06-10", { counterparty: "Shop", description: "Refund" }),
    ]);
    expect(items.filter(({ refunded }) => refunded)).toEqual([]);
  });

  it("gives back the most recent payment first, each payment once", () => {
    const items = analyze([
      tx("-25.00", "2026-10-01", { counterparty: "Shop" }),
      tx("-25.00", "2026-10-20", { counterparty: "Shop" }),
      tx("25.00", "2026-10-25", { counterparty: "Shop", description: "Refund" }),
    ]);
    expect(items.filter(({ refunded }) => refunded).map(({ date }) => date)).toEqual(["2026-10-20"]);
    const twice = analyze([
      tx("-25.00", "2026-10-01", { counterparty: "Shop" }),
      tx("-25.00", "2026-10-20", { counterparty: "Shop" }),
      tx("25.00", "2026-10-25", { counterparty: "Shop", description: "Refund" }),
      tx("25.00", "2026-10-26", { counterparty: "Shop", description: "Refund" }),
      tx("25.00", "2026-10-27", { counterparty: "Shop", description: "Refund" }),
    ]);
    expect(twice.filter(({ refunded }) => refunded).map(({ date }) => date)).toEqual(["2026-10-01", "2026-10-20"]);
  });

  it("counts fee wording as a fee only when the account's own bank takes it", () => {
    const bank = { ...account("a1"), institution: "Example Bank S.p.A." };
    const items = analyze([
      // A merchant's price that happens to use fee words is spending, in any language.
      tx("-6.00", "2026-11-01", { counterparty: "TfL", description: "TFL CONTACTLESS CHARGE" }),
      tx("-8.42", "2026-11-01", { counterparty: "City Parking Charges", description: "City Parking Charges" }),
      tx("-4.99", "2026-11-02", { counterparty: "Food Delivery", description: "Delivery fee" }),
      // No other party, or the bank itself: the bank's own fee.
      tx("-2.00", "2026-11-03", { description: "Monthly account fee" }),
      tx("-1.50", "2026-11-03", { counterparty: "EXAMPLE BANK SPA", description: "Commissione bonifico" }),
    ], [bank, account("a2")]);
    expect(items.map(({ kind }) => kind)).toEqual(["spending", "spending", "spending", "fee", "fee"]);
  });

  it("leaves out zero amounts, closed statuses and undated records, counting what it skipped", () => {
    const { analyzed, skipped } = analyzeTransactions([
      tx("-0.00", "2026-11-01"),
      tx("-5.00", "2026-11-01", { status: "cancelled" }),
      tx("-5.00", "2026-11-01", { status: "other" }),
      tx("-5.00", "2026-11-01", { transactionDate: undefined }),
      tx("-5.00", "2026-11-01", { status: "held" }),
    ], [account("a1")]);
    expect(analyzed).toHaveLength(1);
    expect(skipped).toEqual({ missingDate: 1, unknownStatus: 1 });
  });
});

describe("newestFirst", () => {
  it("sorts a card payment booked days later on the day it was made, as the analysis dates it", () => {
    const late = tx("-6.70", "2026-11-30", { transactionDate: undefined, valueDate: "2026-11-30", bookingDate: "2026-12-04" });
    const between = tx("-10.00", "2026-12-03");
    const newest = tx("-3.09", "2026-12-04");
    expect(newestFirst([late, between, newest])).toEqual([newest, between, late]);
  });
});

describe("periods", () => {
  it("clips months and weeks to the range", () => {
    expect(periodsIn({ dateFrom: "2026-10-15", dateTo: "2026-12-02" }, "month").map(({ period, dateFrom, dateTo }) => [period, dateFrom, dateTo]))
      .toEqual([["2026-10", "2026-10-15", "2026-10-31"], ["2026-11", "2026-11-01", "2026-11-30"], ["2026-12", "2026-12-01", "2026-12-02"]]);
    expect(periodsIn({ dateFrom: "2026-11-18", dateTo: "2026-11-24" }, "week").map(({ period }) => period))
      .toEqual(["2026-11-16", "2026-11-23"]);
  });

  it("compares with the previous period or year", () => {
    expect(comparisonRange({ dateFrom: "2026-11-01", dateTo: "2026-11-30" }, "previous_period"))
      .toEqual({ dateFrom: "2026-10-02", dateTo: "2026-10-31" });
    expect(comparisonRange({ dateFrom: "2028-02-29", dateTo: "2028-03-31" }, "previous_year"))
      .toEqual({ dateFrom: "2027-02-28", dateTo: "2027-03-31" });
    expect(shiftMonths("2026-01-31", 1)).toBe("2026-02-28");
  });
});

describe("summarizeCashFlow", () => {
  it("splits income, spending, refunds and own transfers per currency and period", () => {
    const items = analyze([
      tx("3000.00", "2026-10-01", { counterparty: "Employer" }),
      tx("-100.00", "2026-10-05", { counterparty: "Shop" }),
      tx("40.00", "2026-10-06", { counterparty: "Shop" }),
      tx("-300.00", "2026-10-10", { description: "To Pro Savings" }),
      tx("3000.00", "2026-11-01", { counterparty: "Employer" }),
      tx("-250.00", "2026-11-05", { counterparty: "Shop" }),
      tx("-9.00", "2026-11-06", { counterparty: "Cafe", currency: "GBP" }),
    ]);
    const result = summarizeCashFlow(items, { dateFrom: "2026-11-01", dateTo: "2026-11-30" }, "month",
      { dateFrom: "2026-10-01", dateTo: "2026-10-31" });
    expect(result.totalsByCurrency).toEqual({
      EUR: { income: "3000.00", spending: "250.00", refunds: "0.00", net: "2750.00", transfersBetweenOwnAccounts: { in: "0.00", out: "0.00" }, transactions: 2 },
      GBP: { income: "0.00", spending: "9.00", refunds: "0.00", net: "-9.00", transfersBetweenOwnAccounts: { in: "0.00", out: "0.00" }, transactions: 1 },
    });
    expect(result.comparison?.totalsByCurrency.EUR).toMatchObject({
      income: "3000.00", spending: "100.00", refunds: "40.00", net: "2940.00", transfersBetweenOwnAccounts: { out: "300.00" },
    });
    expect(result.comparison?.changeByCurrency.EUR).toEqual({
      income: { amount: "0.00", percent: "0.0" },
      spending: { amount: "150.00", percent: "150.0" },
      net: { amount: "-190.00", percent: "-6.5" },
    });
    expect(result.comparison?.changeByCurrency.GBP?.spending).toEqual({ amount: "9.00" });
    expect(result.periods).toHaveLength(1);
  });
});

describe("breakDown", () => {
  const items = () => analyze([
    tx("-20.00", "2026-11-01", { counterparty: "Examplemart" }),
    tx("-30.00", "2026-11-08", { counterparty: "EXAMPLEMART S.P.A." }),
    tx("-12.00", "2026-11-02", { counterparty: "Cinema" }),
    tx("-5.00", "2026-11-03", { counterparty: "Bakery" }),
    tx("10.00", "2026-11-09", { counterparty: "Examplemart" }),
    tx("-15.00", "2026-10-02", { counterparty: "Examplemart" }),
  ]);

  it("ranks payees, combines the rest, and shows refunds and change", () => {
    const result = breakDown(items(), [account("a1")], {
      range: { dateFrom: "2026-11-01", dateTo: "2026-11-30" },
      comparison: { dateFrom: "2026-10-01", dateTo: "2026-10-31" },
      groupBy: "payee", direction: "out", limit: 2, includeTransactions: true,
    });
    expect(result.EUR).toMatchObject({
      total: "67.00",
      count: 4,
      groups: [
        { key: "examplemart", total: "50.00", count: 2, sharePercent: "74.6", refunded: "10.00", comparisonTotal: "15.00", change: { amount: "35.00", percent: "233.3" } },
        { key: "cinema", total: "12.00", comparisonTotal: "0.00", change: { amount: "12.00" } },
      ],
      otherGroups: { groups: 1, total: "5.00", count: 1 },
      comparisonTotal: "15.00",
    });
    expect(result.EUR!.groups[0]!.transactions!.map(({ amount }) => amount)).toEqual(["30.00", "20.00"]);
  });

  it("keeps detailed breakdowns within one transaction budget across currencies", () => {
    const many = Array.from({ length: 40 }, (_, payee) => Array.from({ length: 6 }, (_, index) =>
      tx("-1.00", `2026-11-${String(index + 1).padStart(2, "0")}`, {
        counterparty: `Shop ${String.fromCharCode(65 + (payee % 26))}${String.fromCharCode(65 + Math.floor(payee / 26))}`,
        currency: payee % 2 === 0 ? "EUR" : "GBP",
      }))).flat();
    const result = breakDown(analyze(many), [account("a1")], {
      range: { dateFrom: "2026-11-01", dateTo: "2026-11-30" }, comparison: undefined,
      groupBy: "payee", direction: "out", limit: 50, includeTransactions: true,
    });
    const listed = Object.values(result).flatMap(({ groups }) => groups.flatMap(({ transactions }) => transactions ?? []));
    expect(listed.length).toBeLessThanOrEqual(MAX_BREAKDOWN_TRANSACTIONS);
    expect(Object.values(result).every(({ groups }) => groups.every(({ transactions }) => transactions!.length >= 1))).toBe(true);
  });

  it("gives one transaction to the largest groups of each currency in turn when there are more groups than the budget", () => {
    // 60 payees a currency, 50 listed of each: 100 groups for 50 transactions.
    const many = Array.from({ length: 120 }, (_, payee) => tx(`-${payee + 1}.00`, "2026-11-02", {
      counterparty: `Shop ${String.fromCharCode(65 + (payee % 26))}${String.fromCharCode(65 + Math.floor(payee / 26))}`,
      currency: payee % 2 === 0 ? "EUR" : "GBP",
    }));
    const result = breakDown(analyze(many), [account("a1")], {
      range: { dateFrom: "2026-11-01", dateTo: "2026-11-30" }, comparison: undefined,
      groupBy: "payee", direction: "out", limit: 50, includeTransactions: true,
    });
    for (const currency of ["EUR", "GBP"]) {
      const counts = result[currency]!.groups.map(({ transactions }) => transactions?.length ?? 0);
      expect(counts).toEqual([...Array(25).fill(1), ...Array(25).fill(0)]);
    }
  });

  it("shares the transaction budget across currencies however unevenly they list", () => {
    const budget = transactionBudget(new Map([["EUR", 50], ["GBP", 3], ["USD", 50]]));
    const given = (currency: string, count: number) => Array.from({ length: count }, (_, rank) => budget(currency, rank)).reduce((a, b) => a + b, 0);
    expect(given("GBP", 3)).toBe(3);
    expect(given("EUR", 50) + given("GBP", 3) + given("USD", 50)).toBe(MAX_BREAKDOWN_TRANSACTIONS);
    expect(budget("EUR", 0)).toBe(1);
    expect(transactionBudget(new Map([["EUR", 2]]))("EUR", 1)).toBe(MAX_TRANSACTIONS_PER_GROUP);
  });

  it("groups by account and lists income separately", () => {
    const result = breakDown(analyze([
      tx("-20.00", "2026-11-01", { counterparty: "Shop" }),
      tx("1000.00", "2026-11-01", { counterparty: "Employer" }),
    ]), [account("a1", { product: "Conto" })], {
      range: { dateFrom: "2026-11-01", dateTo: "2026-11-30" }, comparison: undefined,
      groupBy: "account", direction: "in", limit: 10, includeTransactions: false,
    });
    expect(result.EUR!.groups).toEqual([expect.objectContaining({ key: "a1", label: "Example Bank Conto EUR", total: "1000.00" })]);
  });
});

describe("findRecurring", () => {
  const monthly = (payee: string, amounts: string[], start = "2026-06-05", extra: Partial<Transaction> = {}) =>
    amounts.map((amount, index) => tx(amount, shiftMonths(start, index), { counterparty: payee, ...extra }));

  it("finds a monthly subscription, its trend and next date, at its new price", () => {
    const [stream] = findRecurring(analyze(monthly("Streamly", ["-9.99", "-9.99", "-9.99", "-12.99"])), "2026-09-20");
    expect(stream).toMatchObject({
      payee: "Streamly", cadence: "monthly", typicalAmount: "12.99", lastAmount: "12.99",
      amountPattern: "fixed", trend: "rising", nextExpectedDate: "2026-10-05", status: "active", monthlyEquivalent: "12.99",
      priceChanges: [{ from: "9.99", to: "12.99" }],
    });
  });

  it("costs a subscription at its price since the last change, however much history is read", () => {
    // A subscription with ten payments at 45.73, then six at 49.90. Read over two years
    // the median was the old price, over one the new: the monthly total moved with the window.
    const amounts = [...Array(10).fill("-45.73"), ...Array(6).fill("-49.90")];
    const [stream] = findRecurring(analyze(monthly("Taxco", amounts, "2025-01-27")), "2026-05-30");
    expect(stream).toMatchObject({ typicalAmount: "49.90", monthlyEquivalent: "49.90", amountPattern: "fixed", trend: "rising" });
  });

  it("keeps a one-off payment between steady ones out of the price", () => {
    // A month of roaming: what it costs stays 20.00 once the bill goes back, and it was no price change.
    const amounts = [...Array(11).fill("-20.00"), "-35.00", "-20.00"];
    const [phone] = findRecurring(analyze(monthly("Phoneco", amounts, "2025-06-10")), "2026-07-15");
    expect(phone).toMatchObject({ typicalAmount: "20.00", monthlyEquivalent: "20.00", amountPattern: "variable" });
    expect(phone?.priceChanges).toBeUndefined();
  });

  it("reads a usage bill's typical amount from its last year", () => {
    // Two years at about 20, the last year at about 40: what it costs now is the last year's.
    const amounts = [...Array(12).fill(0).map((_, index) => `-${(19 + (index % 3)).toFixed(2)}`), ...Array(12).fill(0).map((_, index) => `-${(38 + (index % 5)).toFixed(2)}`)];
    const [stream] = findRecurring(analyze(monthly("City Power", amounts, "2024-06-10")), "2026-06-15");
    expect(stream).toMatchObject({ typicalAmount: "39.00", amountPattern: "variable" });
  });

  it("marks an active schedule overdue more than five days after its expected date", () => {
    const gym = analyze(monthly("Gym", ["-30.00", "-30.00", "-30.00"]));
    expect(findRecurring(gym, "2026-09-10")[0]).toMatchObject({ nextExpectedDate: "2026-09-05", status: "active" });
    expect(findRecurring(gym, "2026-09-10")[0]!.overdue).toBeUndefined();
    // A payment out to others that stops is most often cancelled.
    expect(findRecurring(gym, "2026-09-11")[0]).toMatchObject({ status: "active", overdue: "looks_stopped" });
    // Stopped is surer than overdue: the flag goes.
    expect(findRecurring(gym, "2026-10-20")[0]!.overdue).toBeUndefined();
    // Income that stops is worth a look.
    const pay = analyze(monthly("Employer", ["3000.00", "3000.00", "3000.00"]));
    expect(findRecurring(pay, "2026-09-11")[0]).toMatchObject({ direction: "in", overdue: "missed" });
    // So is a regular move to one of the owner's own accounts.
    const savings = analyze(["-200.00", "-200.00", "-200.00"].map((amount, index) => tx(amount, shiftMonths("2026-06-05", index), { description: "To EUR Savings" })));
    expect(findRecurring(savings, "2026-09-11")[0]).toMatchObject({ kind: "internal_transfer", direction: "out", overdue: "missed" });
  });

  it("marks a schedule stopped after one and a half cycles without a payment", () => {
    const [stream] = findRecurring(analyze(monthly("Gym", ["-30.00", "-30.00", "-30.00"])), "2026-10-20");
    expect(stream).toMatchObject({ status: "stopped", amountPattern: "fixed", trend: "stable" });
  });

  it("merges same-day payments to one payee and finds regular income", () => {
    const items = analyze([
      ...monthly("Google Cloud Ab1", ["-2.00", "-2.00", "-2.00"]),
      ...monthly("Google Cloud Cd2", ["-1.00", "-1.50", "-1.00"]),
      ...monthly("Employer", ["3000.00", "3000.00", "3100.00"], "2026-06-27"),
    ]);
    const found = findRecurring(items, "2026-08-28");
    expect(found.map(({ payee, direction, typicalAmount, occurrences }) => ({ payee, direction, typicalAmount, occurrences }))).toEqual([
      { payee: "Employer", direction: "in", typicalAmount: "3000.00", occurrences: 3 },
      { payee: "Google Cloud", direction: "out", typicalAmount: "3.00", occurrences: 3 },
    ]);
  });

  it("leaves out a bank's charge for one of your own transactions, but keeps a fee on a schedule", () => {
    // Wise books its fee for each conversion or top-up on its own line: these follow what you
    // did, not a schedule, however regular the dates happen to be.
    const charges = ["2026-01-20", "2026-04-18", "2026-07-18", "2026-10-17"].map((date, index) =>
      tx("-0.40", date, { description: `FEE-BALANCE-123456789${index} Wise Charges for: BALANCE-123456789${index}` }));
    const analyzed = analyze(charges);
    expect(analyzed.every(({ kind }) => kind === "fee")).toBe(true);
    expect(findRecurring(analyzed, "2026-11-01")).toEqual([]);
    const planFee = ["2026-01-20", "2026-04-20", "2026-07-20", "2026-10-20"].map((date) => tx("-5.00", date, { description: "Quarterly account fee" }));
    expect(findRecurring(analyze(planFee), "2026-11-01")).toMatchObject([{ kind: "fee", cadence: "quarterly" }]);
  });

  it("leaves out payments given back in full", () => {
    // Ordered and returned every month: nothing was paid on a schedule.
    const items = analyze([
      ...monthly("Fashionshop", ["-25.00", "-25.00", "-25.00"]),
      ...monthly("Fashionshop", ["25.00", "25.00", "25.00"], "2026-06-09"),
    ]);
    expect(items.filter(({ refunded }) => refunded).length).toBe(3);
    expect(findRecurring(items, "2026-08-20")).toEqual([]);
  });

  it("ignores frequent purchases of varying amounts at one shop", () => {
    const items = analyze(["01", "08", "15", "22", "29"].map((day, index) =>
      tx(index % 2 === 0 ? "-12.00" : "-48.00", `2026-10-${day}`, { counterparty: "Supermarket" })));
    expect(findRecurring(items, "2026-11-01")).toEqual([]);
  });

  it("needs a steady amount at a shop, café or store at any cadence, not for other payees", () => {
    const owner = (entries: Array<[string, SpendingCategory]>): CategoryDecisions => ({
      out: new Map(entries.map(([payeeKey, category]) => [payeeKey, { payeeKey, category, decidedAt: 0, source: "you" }])),
      in: new Map(),
    });
    const quarterly = (payee: string, amounts: string[]) =>
      amounts.map((amount, index) => tx(amount, shiftMonths("2026-01-06", index * 3), { counterparty: payee }));
    const accounts = [account("a1"), account("a2")];
    const found = (transactions: Transaction[], decisions: CategoryDecisions) =>
      findRecurring(analyzeTransactions(transactions, accounts, decisions).analyzed, "2026-11-01").map(({ payee }) => payee);

    // Four trips to the supermarket about three months apart: shopping, not a bill.
    const trips = quarterly("Supermarket", ["-9.17", "-19.98", "-2.70", "-5.41"]);
    expect(found(trips, owner([["supermarket", "groceries"]]))).toEqual([]);
    // A box at the same price every time is a schedule, whatever its category.
    const box = quarterly("Veg Box", ["-30.00", "-30.00", "-32.00", "-32.00"]);
    expect(found(box, owner([["veg box", "groceries"]]))).toEqual(["Veg Box"]);
    // Bills and subscriptions billed by use vary, and stay recurring.
    const usage = quarterly("Cloud Host", ["-3.00", "-33.00", "-12.00", "-7.50"]);
    expect(found(usage, owner([["cloud host", "subscriptions"]]))).toEqual(["Cloud Host"]);
    // Without a category, the dates decide as before.
    expect(found(trips, NO_DECISIONS)).toEqual(["Supermarket"]);
  });

  it("projects upcoming occurrences and flags a late one", () => {
    const found = findRecurring(analyze([
      ...monthly("Rent", ["-900.00", "-900.00", "-900.00"], "2026-08-01"),
      ...monthly("Phone", ["-10.00", "-10.00", "-10.00"], "2026-07-25"),
    ]), "2026-10-29");
    expect(projectUpcoming(found, "2026-10-29", "2026-11-30").map(({ date, payee, late }) => ({ date, payee, late }))).toEqual([
      { date: "2026-10-25", payee: "Phone", late: true },
      { date: "2026-11-01", payee: "Rent", late: undefined },
      { date: "2026-11-25", payee: "Phone", late: undefined },
    ]);
  });
});

describe("reviewActivity", () => {
  it("flags duplicates, fees, price rises, missed income, unusual and new payees", () => {
    const history = [
      ...["2026-07-05", "2026-08-05", "2026-09-05"].map((date) => tx("-9.99", date, { counterparty: "Streamly" })),
      tx("-10.99", "2026-10-05", { counterparty: "Streamly" }),
      ...["2026-07-27", "2026-08-27", "2026-09-27"].map((date) => tx("3000.00", date, { counterparty: "Employer" })),
      ...["2026-07-10", "2026-08-10", "2026-09-10"].map((date) => tx("-20.00", date, { counterparty: "Cafe" })),
      ...Array.from({ length: 8 }, (_, index) => tx("-15.00", `2026-09-${String(index + 11)}`, { counterparty: `Shop ${"ABCDEFGH"[index]}` })),
      tx("-90.00", "2026-10-12", { counterparty: "Cafe" }),
      tx("-17.08", "2026-10-14", { counterparty: "Domains" }),
      tx("-17.08", "2026-10-15", { counterparty: "Domains" }),
      tx("-3.00", "2026-10-16", { description: "Commissione bonifico" }),
      tx("-950.00", "2026-10-18", { counterparty: "Airline" }),
    ];
    const { findings } = reviewActivity(analyze(history), { dateFrom: "2026-10-01", dateTo: "2026-10-31" }, "2026-11-10");
    expect(findings.map(({ type, payee }) => [type, payee])).toEqual([
      ["possible_duplicate", "Domains"],
      ["fee", "Commissione bonifico"],
      ["price_increase", "Streamly"],
      ["missed_recurring", "Employer"],
      ["unusual_amount", "Cafe"],
      ["large_payment", "Airline"],
    ]);
    expect(findings[0]!.transactions).toHaveLength(2);
    expect(findings.find(({ type }) => type === "missed_recurring")).toMatchObject({ direction: "in" });
    // Every one of these is worth the owner's look, missed income included.
    expect(findings.every(({ needsYou }) => needsYou)).toBe(true);
  });

  it("flags a regular payment as missed only once past the same grace as finance_list_recurring, and a stopped own transfer as needing you", () => {
    const history = [
      ...["2026-07-05", "2026-08-05", "2026-09-05"].map((date) => tx("-30.00", date, { counterparty: "Gym" })),
      ...["2026-07-05", "2026-08-05", "2026-09-05"].map((date) => tx("-200.00", date, { description: "To EUR Savings" })),
    ];
    const missed = (today: string) => reviewActivity(analyze(history), { dateFrom: "2026-10-01", dateTo: "2026-10-31" }, today).findings
      .filter(({ type }) => type === "missed_recurring")
      .map(({ payee, needsYou }) => [payee, needsYou]);
    // Due 5 October: five days late may still arrive.
    expect(missed("2026-10-10")).toEqual([]);
    expect(missed("2026-10-11").sort()).toEqual([["Gym", false], ["To EUR Savings", true]]);
  });

  it("marks a missed payment out and a new payee as for information only", () => {
    const history = [
      ...["2026-07-05", "2026-08-05", "2026-09-05"].map((date) => tx("-30.00", date, { counterparty: "Gym" })),
      tx("-25.00", "2026-10-07", { counterparty: "Bookshop" }),
    ];
    const { findings } = reviewActivity(analyze(history), { dateFrom: "2026-10-01", dateTo: "2026-10-31" }, "2026-11-10");
    expect(findings.map(({ type, payee, needsYou }) => [type, payee, needsYou])).toEqual([
      ["missed_recurring", "Gym", false],
      ["new_payee", "Bookshop", false],
    ]);
  });

  it("flags the price changes finance_list_recurring lists, at either baseline when it covers the steps", () => {
    // A steady 20, a step to 24 in September; usage-billed Cloudmeter varies every time.
    const history = [
      ...["-20.00", "-20.00", "-20.00", "-20.00", "-20.00", "-24.00"].map((amount, index) => tx(amount, `2026-0${index + 4}-05`, { counterparty: "Cloudbox" })),
      ...["-40.00", "-55.00", "-48.00", "-61.00", "-44.00", "-58.00"].map((amount, index) => tx(amount, `2026-0${index + 4}-07`, { counterparty: "Cloudmeter" })),
    ];
    const range = { dateFrom: "2026-09-01", dateTo: "2026-09-30" };
    for (const from of ["2026-06-01", "2026-03-01"]) {
      const items = analyze(history.filter(({ transactionDate }) => transactionDate! >= from));
      const { findings } = reviewActivity(items, range, "2026-09-10", from);
      expect(findings.filter(({ type }) => type === "price_increase").map(({ payee, amount, date, detail }) => ({ payee, amount, date, detail }))).toEqual([
        { payee: "Cloudbox", amount: "24.00", date: "2026-09-05", detail: "Recurring monthly payment went up from 20.00 to 24.00" },
      ]);
      expect(findRecurring(items, "2026-09-10").find(({ payee }) => payee === "Cloudbox")?.priceChanges).toEqual([{ date: "2026-09-05", from: "20.00", to: "24.00" }]);
    }
  });

  it("does not count a step from a price paid once, or a jump to over twice the price", () => {
    const steps = (payee: string, amounts: string[]) => amounts.map((amount, index) => tx(amount, `2026-0${index + 4}-05`, { counterparty: payee }));
    const items = analyze([
      // A plan change to 75, then 84 the next month: 75 was never a settled price.
      ...steps("Planbox", ["-18.00", "-18.00", "-18.00", "-18.00", "-75.00", "-84.00"]),
      // 10 to 25 in September: an unusual payment, not a price.
      ...steps("Tenbox", ["-10.00", "-10.00", "-10.00", "-10.00", "-10.00", "-25.00"]),
    ]);
    const { findings } = reviewActivity(items, { dateFrom: "2026-09-01", dateTo: "2026-09-30" }, "2026-09-10", "2026-04-01");
    expect(findings.filter(({ type }) => type === "price_increase")).toEqual([]);
    // Both are far above what was usual, so both are still flagged, as unusual payments.
    expect(findings.filter(({ type }) => type === "unusual_amount").map(({ payee }) => payee).sort()).toEqual(["Planbox", "Tenbox"]);
  });

  it("flags a price rise once, in the month it happened, and never a fall or a rise in income", () => {
    const monthly = (payee: string, amounts: string[]) => amounts.map((amount, index) => tx(amount, shiftMonths("2026-03-05", index), { counterparty: payee }));
    const items = analyze([
      ...monthly("Cloudbox", ["-20.00", "-20.00", "-20.00", "-20.00", "-20.00", "-24.00", "-24.00"]),
      ...monthly("Cheaperbox", ["-20.00", "-20.00", "-20.00", "-20.00", "-20.00", "-20.00", "-15.00"]),
      ...monthly("Employer", ["3000.00", "3000.00", "3000.00", "3000.00", "3000.00", "3000.00", "3300.00"]),
    ]);
    const rises = (dateFrom: string, dateTo: string) => reviewActivity(items, { dateFrom, dateTo }, "2026-09-10", "2026-03-01").findings
      .filter(({ type }) => type === "price_increase").map(({ payee, date }) => ({ payee, date }));
    expect(rises("2026-08-01", "2026-08-31")).toEqual([{ payee: "Cloudbox", date: "2026-08-05" }]);
    expect(rises("2026-09-01", "2026-09-30")).toEqual([]);
    const recurring = findRecurring(items, "2026-09-10");
    expect(recurring.find(({ payee }) => payee === "Cheaperbox")?.priceChanges).toEqual([{ date: "2026-09-05", from: "20.00", to: "15.00" }]);
    expect(recurring.find(({ payee }) => payee === "Employer")?.priceChanges).toEqual([{ date: "2026-09-05", from: "3000.00", to: "3300.00" }]);
  });

  it("flags a rise in the period after three newer price changes, which the list leaves out", () => {
    const monthly = (payee: string, amounts: string[]) => amounts.map((amount, index) => tx(amount, shiftMonths("2025-12-05", index), { counterparty: payee }));
    const items = analyze(monthly("Stepbox", ["-10.00", "-10.00", "-11.00", "-11.00", "-12.00", "-12.00", "-13.00", "-13.00", "-14.00", "-14.00"]));
    const [stepbox] = findRecurring(items, "2026-09-10");
    expect(stepbox?.priceChanges?.map(({ date }) => date)).toEqual(["2026-08-05", "2026-06-05", "2026-04-05"]);
    // Costed from the latest step, never an earlier one.
    expect(stepbox).toMatchObject({ typicalAmount: "14.00", amountPattern: "fixed" });
    const { findings } = reviewActivity(items, { dateFrom: "2026-02-01", dateTo: "2026-02-28" }, "2026-09-10", "2025-12-01");
    expect(findings.filter(({ type }) => type === "price_increase").map(({ detail, date }) => ({ detail, date }))).toEqual([
      { detail: "Recurring monthly payment went up from 10.00 to 11.00", date: "2026-02-05" },
    ]);
  });

  it("leaves a payment given back in full out of the price before", () => {
    const items = analyze([
      ...["2026-05-05", "2026-06-05", "2026-07-05"].map((date) => tx("-20.00", date, { counterparty: "Cloudbox" })),
      tx("-50.00", "2026-08-05", { counterparty: "Cloudbox" }),
      tx("50.00", "2026-08-07", { counterparty: "Cloudbox", description: "Refund" }),
      tx("-22.00", "2026-09-05", { counterparty: "Cloudbox" }),
    ]);
    expect(items.filter(({ refunded }) => refunded !== undefined)).toHaveLength(1);
    const { findings } = reviewActivity(items, { dateFrom: "2026-09-01", dateTo: "2026-09-30" }, "2026-09-10", "2026-05-01");
    expect(findings.filter(({ type }) => type === "price_increase").map(({ detail, transactions }) => ({ detail, amounts: transactions.map(({ amount }) => amount) }))).toEqual([
      { detail: "Recurring monthly payment went up from 20.00 to 22.00", amounts: ["22.00", "20.00", "20.00", "20.00"] },
    ]);
  });

  it("treats repeat purchases of a usual amount as a habit, not a duplicate", () => {
    const coffee = (date: string) => tx("-3.70", date, { counterparty: "Bar Alta Porta" });
    const items = analyze([
      ...["2026-10-02", "2026-10-09", "2026-10-16"].map(coffee),
      coffee("2026-11-10"),
      coffee("2026-11-11"),
      tx("-4.20", "2026-11-12", { counterparty: "Example Cafe" }),
      tx("-4.20", "2026-11-12", { counterparty: "Example Cafe" }),
    ]);
    const { findings } = reviewActivity(items, { dateFrom: "2026-11-01", dateTo: "2026-11-19" }, "2026-11-19");
    expect(findings.filter(({ type }) => type === "possible_duplicate").map(({ payee }) => payee)).toEqual(["Example Cafe"]);
  });

  it("keeps payments with different references apart and judges new payees only on accounts with history", () => {
    const items = analyze([
      tx("-20.00", "2026-10-01", { counterparty: "Cafe" }),
      // a2 opened at the end of the baseline: its payees are not judged.
      tx("-30.00", "2026-10-29", { counterparty: "Airline", accountId: "a2" }),
      tx("-10.00", "2026-11-04", { counterparty: "Tax Office", description: "40844160693 Tax Office" }),
      tx("-10.00", "2026-11-04", { counterparty: "Tax Office", description: "40843842291 Tax Office" }),
      tx("-25.00", "2026-11-05", { counterparty: "Bookshop" }),
      tx("-25.00", "2026-11-05", { counterparty: "Grocer", accountId: "a2" }),
    ]);
    const { findings } = reviewActivity(items, { dateFrom: "2026-11-01", dateTo: "2026-11-19" }, "2026-11-19", "2026-09-15");
    expect(findings.map(({ type, payee }) => [type, payee])).toEqual([
      ["new_payee", "Bookshop"],
      ["new_payee", "Tax Office"],
    ]);
  });

  it("leaves out a payment given back in full", () => {
    const items = analyze([
      tx("-20.00", "2026-10-01", { counterparty: "Cafe" }),
      tx("-25.00", "2026-11-05", { counterparty: "Bookshop" }),
      tx("25.00", "2026-11-07", { counterparty: "Bookshop" }),
      tx("-30.00", "2026-11-06", { counterparty: "Toyshop" }),
      tx("10.00", "2026-11-08", { counterparty: "Toyshop" }), // in part: still worth a look
    ]);
    const { findings } = reviewActivity(items, { dateFrom: "2026-11-01", dateTo: "2026-11-19" }, "2026-11-19", "2026-09-15");
    expect(findings.map(({ type, payee }) => [type, payee])).toEqual([["new_payee", "Toyshop"]]);
  });

  it("does not report a regular payment as missed before it is due", () => {
    const history = ["2026-08-27", "2026-09-27", "2026-10-27"].map((date) => tx("3000.00", date, { counterparty: "Employer" }));
    const { findings } = reviewActivity(analyze(history), { dateFrom: "2026-11-01", dateTo: "2026-11-30" }, "2026-11-20");
    expect(findings).toEqual([]);
  });
});

describe("coverage", () => {
  it("counts an account's late history as unknown even when the account list lacks it", () => {
    const history = { storedFrom: new Map([["gone", "2026-05-01"]]), accounts: [], unsynced: [], dataAsOf: undefined } as unknown as StoredHistory;
    expect(coverageOf(history, "2026-01-01")).toEqual({
      complete: false,
      incompleteReasons: ["history_unavailable"],
      lateAccounts: [{ accountId: "gone", storedFrom: "2026-05-01" }],
    });
  });
});
