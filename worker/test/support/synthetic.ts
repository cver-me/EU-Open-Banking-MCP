// A made-up owner's banking history, shaped like a real one and generated from code, so the
// answer-size report never needs real data. Twenty-five months (two years: as much as a sync reads
// right after a bank is connected) up
// to `today` across four accounts at three banks in two currencies: salary and rent, bills and
// subscriptions (one price rise), groceries and eating out, card top-ups and currency exchanges
// between the owner's own accounts, moves to savings that are not connected, a parent's monthly
// money, refunds, cash, fees, and a few pending payments. The same `today` gives the same history.
import type { PayeeCategory, SpendingCategory } from "../../src/analysis/categories";
import { CATEGORY_VERSION } from "../../src/analysis/categories";
import { payeeKey } from "../../src/analysis/payee";
import { shiftMonths } from "../../src/analysis/periods";
import { addDays, todayIsoDate } from "../../src/lib/dates";
import type { Balance, Transaction } from "../../src/finance";
import { openStore, seed, type SeededAccount } from "./worker";

const HOLDER = "Sofia Conti";
const ACCOUNTS = {
  intesa: "a1111111-1111-4111-8111-111111111111",
  revolutEur: "b2222222-2222-4222-8222-222222222222",
  revolutGbp: "c3333333-3333-4333-8333-333333333333",
  starling: "d4444444-4444-4444-8444-444444444444",
} as const;

type AccountKey = keyof typeof ACCOUNTS;

/** Deterministic numbers from a seed (mulberry32). */
function random(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function decimal(cents: number): string {
  return (cents / 100).toFixed(2);
}

/** The first day of each month from `months` before today's month to today's, in order. */
function monthStarts(today: string, months: number): string[] {
  return Array.from({ length: months + 1 }, (_, index) => shiftMonths(`${today.slice(0, 7)}-01`, index - months));
}

/** Italian banks write the card payment's own date into the description. */
function italianDate(date: string): string {
  const [year, month, day] = date.split("-");
  return `${day}/${month}/${year}`;
}

const NAME_STARTS = ["Bottega", "Caffè", "Casa", "Studio", "Mercato", "Libreria", "Ottica", "Farmacia", "Garage", "Officina", "Galleria", "Enoteca", "Panificio", "Osteria", "Boutique", "Atelier", "Emporio", "Ferramenta", "Tabaccheria", "Profumeria", "Lavanderia", "Cartoleria", "Gelateria", "Pasticceria", "Pizzeria"];
const NAME_ENDS = ["Aurora", "Brera", "Navigli", "Duomo", "Isola", "Porta Romana", "Ticinese", "Sempione", "Lambrate", "Bovisa", "Centrale", "Garibaldi", "Loreto", "Moscova", "Solari", "Tortona", "Vercelli", "Washington", "Wagner", "Lima", "Turro", "Gorla", "Precotto", "Corvetto", "Rogoredo"];
/** Local shops a long-held account has paid a few times each. */
const SHOPS = NAME_STARTS.flatMap((start) => NAME_ENDS.map((end) => `${start} ${end}`)).slice(0, 600);
const BUSY_CATEGORIES: SpendingCategory[] = ["shopping", "eating_out", "groceries", "health", "leisure", "personal_care", "home", "transport"];

/** Months before today's the history starts: two years, the most a sync reads. */
export const HISTORY_MONTHS = 24;

/** The whole made-up history, from its first day to `today`. */
export function historyRange(today: string): { dateFrom: string; dateTo: string } {
  return { dateFrom: monthStarts(today, HISTORY_MONTHS)[0]!, dateTo: today };
}

/** `busy` adds the 600 shops: what the answer-size report needs to see answers at their largest. */
function syntheticHistory(today: string, { busy = false } = {}): { accounts: SeededAccount[]; categories: PayeeCategory[] } {
  const next = random(20261208);
  const between = (low: number, high: number) => Math.round(low + next() * (high - low));
  const starts = monthStarts(today, HISTORY_MONTHS);
  const lastMonth = starts[starts.length - 2]!.slice(0, 7);

  const records: Record<AccountKey, Array<Partial<Transaction>>> = { intesa: [], revolutEur: [], revolutGbp: [], starling: [] };
  /** Cents of each named kind of record, for the closing balances. */
  const totals: Record<string, number> = {};
  let sequence = 0;
  /** Adds a record when its date has come; pending when it is within the last two days. */
  const add = (account: AccountKey, date: string, cents: number, direction: "debit" | "credit", fields: Partial<Transaction>, fact?: string) => {
    if (date > today) return;
    sequence += 1;
    const pending = date >= addDays(today, -1) && direction === "debit" && fields.status === undefined;
    records[account].push({
      amount: decimal(cents),
      direction,
      transactionDate: date,
      ...(pending ? { status: "pending" } : { bookingDate: date }),
      reference: `syn-${sequence}`,
      ...fields,
    });
    if (fact !== undefined) totals[fact] = (totals[fact] ?? 0) + cents;
  };
  const intesaCard = (date: string, merchant: string) =>
    `PAGAMENTO POS EFFETTUATO IL ${italianDate(date)} MEDIANTE LA CARTA 1234 XXXX XXXX XX56 PRESSO ${merchant}`;

  for (const [index, start] of starts.entries()) {
    const month = start.slice(0, 7);
    const day = (n: number) => `${month}-${String(n).padStart(2, "0")}`;

    // Intesa: salary, rent, bills, groceries by card, the bank's fee, cash, and a parent's money.
    add("intesa", day(27), 285_000, "credit", { counterparty: "EXAMPLE TECH SRL", description: "Bonifico a Vostro favore disposto da: MITT.: EXAMPLE TECH SRL STIPENDIO" }, "salary");
    add("intesa", day(1), 95_000, "debit", { counterparty: "Immobiliare Duomo Srl", description: "Bonifico da Voi disposto a favore di: Immobiliare Duomo Srl affitto" }, "rent");
    add("intesa", day(5), 2_895, "debit", { counterparty: "FASTWEB SPA", description: "Addebito diretto SDD FASTWEB SPA" }, "fastweb");
    add("intesa", day(8), 999, "debit", { counterparty: "ILIAD ITALIA", description: "Addebito diretto SDD ILIAD ITALIA" }, "iliad");
    if (index % 2 === 0) add("intesa", day(14), between(6_800, 11_200), "debit", { counterparty: "ENEL ENERGIA", description: "Addebito diretto SDD ENEL ENERGIA" }, "enel");
    add("intesa", day(28), 450, "debit", { description: "Canone mensile conto" }, "fees");
    add("intesa", day(3), 30_000, "credit", { counterparty: "GIORGIO CONTI", description: "Bonifico a Vostro favore disposto da: MITT.: GIORGIO CONTI" }, "parent");
    for (const week of [2, 9, 16, 23]) {
      const date = day(week + between(0, 3));
      add("intesa", date, between(3_800, 9_400), "debit", { description: intesaCard(date, "ESSELUNGA MILANO") }, "esselunga");
    }
    if (index % 3 === 1) add("intesa", day(19), 10_000, "debit", { description: "PREL. SPORT. AUT CON CARTA 1234" }, "cash");

    // Card top-up of Revolut from Intesa: one move, both sides listed.
    const topUp = day(10);
    add("intesa", topUp, 20_000, "debit", { description: intesaCard(topUp, "REVOLUT") }, "topUp");
    add("revolutEur", topUp, 20_000, "credit", { description: "Top-Up by *1234" });
    // A bank transfer to her own Revolut, by her full name.
    if (index % 4 === 2) {
      add("intesa", day(12), 50_000, "debit", { counterparty: HOLDER, description: `Bonifico da Voi disposto a favore di: ${HOLDER}` }, "ownTransfer");
      add("revolutEur", day(12), 50_000, "credit", { counterparty: HOLDER.toUpperCase(), description: `Payment from ${HOLDER}` });
    }

    // Revolut EUR: subscriptions, eating out, transport, shopping, and savings that are not connected.
    const spotify = index >= 9 ? 1_199 : 1_099;
    add("revolutEur", day(4), spotify, "debit", { counterparty: "Spotify", description: "Spotify" }, "spotify");
    add("revolutEur", day(15), 1_399, "debit", { counterparty: "Netflix", description: "Netflix.com" }, "netflix");
    add("revolutEur", day(20), 10_000, "debit", { description: "To EUR Savings" }, "vault");
    for (const meal of [6, 13, 21, 25]) {
      add("revolutEur", day(meal), between(1_400, 6_200), "debit", { counterparty: index % 2 === 0 ? "Trattoria Da Mario" : "Bar Centrale", description: index % 2 === 0 ? "Trattoria Da Mario" : "Bar Centrale" }, "eatingOut");
    }
    add("revolutEur", day(11), between(900, 2_600), "debit", { counterparty: "Uber", description: "Uber *Trip" }, "uber");
    add("revolutEur", day(17), between(1_900, 8_900), "debit", { counterparty: "Amazon", description: "Amazon.it" }, "amazon");

    // Currency exchange EUR to GBP, every other month.
    if (index % 2 === 1) {
      const eur = 50_000;
      const gbp = Math.round(eur * (0.84 + next() * 0.03));
      add("revolutEur", day(18), eur, "debit", { description: "Exchanged to GBP", originalAmount: decimal(gbp), originalCurrency: "GBP" }, "exchangedEur");
      add("revolutGbp", day(18), gbp, "credit", { description: "Exchanged from EUR", originalAmount: decimal(eur), originalCurrency: "EUR" }, "exchangedGbp");
    }
    // Revolut GBP: London spending.
    if (index % 2 === 1) {
      add("revolutGbp", day(22), between(1_200, 2_400), "debit", { counterparty: "TfL Travel Charge", description: "TfL Travel Charge" }, "tfl");
      add("revolutGbp", day(23), between(600, 1_500), "debit", { counterparty: "Pret A Manger", description: "Pret A Manger" }, "pret");
    }

    // Starling GBP: freelance income, UK bills, and the Easy Saver space (not connected).
    if (index % 2 === 0) add("starling", day(9), 120_000, "credit", { counterparty: "Example Studio Ltd", description: "Example Studio Ltd invoice" }, "freelance");
    add("starling", day(7), between(3_100, 5_200), "debit", { counterparty: "Octopus Energy", description: "Octopus Energy" }, "octopus");
    add("starling", day(16), 5_000, "debit", { description: "Transfer into Easy Saver" }, "saver");
    add("starling", day(24), between(2_500, 7_800), "debit", { counterparty: "Tesco", description: "Tesco Stores" }, "tesco");
    add("starling", day(26), between(1_000, 4_000), "debit", { counterparty: "Kiosk 42", description: "Kiosk 42" }, "kiosk");
  }

  // One refund, from the shop she buys from online, two months back.
  add("revolutEur", `${starts[starts.length - 3]!.slice(0, 7)}-21`, 3_499, "credit", { counterparty: "Amazon", description: "Refund from Amazon" }, "refund");
  // A cancelled payment, never money that moved.
  add("revolutEur", `${lastMonth}-19`, 12_000, "debit", { counterparty: "Ryanair", description: "Ryanair", status: "cancelled" });

  const shops = busy ? SHOPS : [];
  for (const shop of shops) {
    const visits = between(1, 4);
    for (let visit = 0; visit < visits; visit += 1) {
      const month = starts[between(0, starts.length - 1)]!.slice(0, 7);
      add(next() < 0.5 ? "intesa" : "revolutEur", `${month}-${String(between(1, 28)).padStart(2, "0")}`, between(300, 12_000), "debit", { counterparty: shop, description: shop });
    }
  }

  const decided = (name: string, category: SpendingCategory, owner = false): PayeeCategory => owner
    ? { payeeKey: payeeKey(name), category, source: "you", decidedAt: 1 }
    : { payeeKey: payeeKey(name), category, source: "model", confidence: 0.9, probabilities: { [category]: 0.9 }, version: CATEGORY_VERSION, basedOnTransactions: 12, decidedAt: 1 };
  const categories = [
    decided("Immobiliare Duomo Srl", "home"),
    decided("FASTWEB SPA", "bills"),
    decided("ILIAD ITALIA", "bills"),
    decided("ENEL ENERGIA", "bills"),
    decided("ESSELUNGA MILANO", "groceries"),
    decided("Spotify", "subscriptions"),
    decided("Netflix", "subscriptions"),
    decided("Trattoria Da Mario", "eating_out"),
    decided("Bar Centrale", "eating_out", true),
    decided("Uber", "transport"),
    decided("Amazon", "shopping"),
    decided("TfL Travel Charge", "transport"),
    decided("Pret A Manger", "eating_out"),
    decided("Octopus Energy", "bills"),
    decided("Tesco", "groceries"),
    decided("Ryanair", "travel"),
    ...shops.filter((_, index) => index % 7 !== 0).map((shop, index) => decided(shop, BUSY_CATEGORIES[index % BUSY_CATEGORIES.length]!)),
  ];

  const sum = (facts: string[]) => facts.reduce((total, fact) => total + (totals[fact] ?? 0), 0);
  const balance = (base: number, ins: string[], outs: string[]) => base + sum(ins) - sum(outs);
  const balances: Record<AccountKey, number> = {
    intesa: balance(420_000, ["salary", "parent"], ["rent", "fastweb", "iliad", "enel", "fees", "esselunga", "cash", "topUp", "ownTransfer"]),
    revolutEur: balance(80_000, ["topUp", "ownTransfer", "refund"], ["spotify", "netflix", "vault", "eatingOut", "uber", "amazon", "exchangedEur"]),
    revolutGbp: balance(12_000, ["exchangedGbp"], ["tfl", "pret"]),
    starling: balance(150_000, ["freelance"], ["octopus", "saver", "tesco", "kiosk"]),
  };
  const balancesOf = (key: AccountKey): Array<Partial<Balance>> => [
    { amount: decimal(balances[key]), balanceType: "closing_booked", referenceDate: today },
    { amount: decimal(balances[key]), balanceType: "interim_available", referenceDate: today },
  ];

  const from = starts[0]!;
  const accounts: SeededAccount[] = [
    { accountId: ACCOUNTS.intesa, institution: "Intesa Sanpaolo", country: "IT", currency: "EUR", name: HOLDER.toUpperCase(), product: "XME Conto", coverageFrom: from, transactions: records.intesa, balances: balancesOf("intesa") },
    { accountId: ACCOUNTS.revolutEur, institution: "Revolut", country: "LT", currency: "EUR", name: HOLDER, product: "Personal EUR", coverageFrom: from, transactions: records.revolutEur, balances: balancesOf("revolutEur") },
    { accountId: ACCOUNTS.revolutGbp, institution: "Revolut", country: "LT", currency: "GBP", name: HOLDER, product: "Personal GBP", coverageFrom: from, transactions: records.revolutGbp, balances: balancesOf("revolutGbp") },
    { accountId: ACCOUNTS.starling, institution: "Starling Bank", country: "GB", currency: "GBP", name: HOLDER, product: "Personal", coverageFrom: from, transactions: records.starling, balances: balancesOf("starling") },
  ];

  return { accounts, categories };
}

/** Seeds the store with the synthetic history up to `today`, synced two hours ago. */
export async function seedSynthetic(today = todayIsoDate(), options: { busy?: boolean } = {}): Promise<void> {
  const history = syntheticHistory(today, options);
  await seed(history.accounts, { today, syncedAt: Date.now() - 2 * 3_600_000 });
  await openStore().savePayeeCategories("out", history.categories);
}
