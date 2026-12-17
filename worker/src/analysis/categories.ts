// Payee categories (docs/payee-categories.md, docs/income-categories.md). Each payee can have
// two: a spending category for money paid to it, and an income category for money it sends.
// Fees, cash and transfers found by the rules get a fixed category from their kind; payees get
// theirs from the Workers AI decision model or from the owner, whose answer always wins.
// Two answers also change a kind: "transfers" turns a payee's money into internal transfers
// (the owner's own accounts the rules could not recognise), and the income category
// "money_back" turns its income into refunds (cashback, rewards, a share paid back).
import { z } from "zod";
import type { AccountSummary } from "../finance";
import { distinct, groupBy } from "../lib/collections";
import { medianAmount } from "../lib/money";
import type { AnalyzedTransaction } from "./classify";
import { UNKNOWN_PAYEE_KEY } from "./payee";
import type { SamePayees } from "./same-payees";
import { CARD_PAYMENT_TYPES, CARD_WORDING, MASKED_CARD_IN_DESCRIPTION, matchesAny, MONEY_BACK_WORDING } from "./wording";

/** Options the model chooses from, with the criteria it sees. Spending payees only. */
export const SPENDING_CATEGORIES = {
  groceries: "Supermarkets and hypermarkets (Esselunga, Coop, Conad, Iper, Albert Heijn, Tesco, Sainsbury's), food shops, bakeries, butchers, pasta makers and markets: food to eat at home",
  eating_out: "Restaurants, pizzerias, cafés, bars, coffee shops, motorway restaurants (Autogrill), takeaways and food delivery",
  transport: "Public transport and transit card readers (TfL, OVpay, Trenord, metro), trains (Trainline, Trenitalia), taxis and ride-hailing, bike or scooter hire, fuel stations (Esso, Eni, Q8), motorway toll booths (Autostrade, ASPI, SATAP, often named after a motorway exit such as Milano Sud), parking",
  travel: "Flights, hotels and holiday lodging, travel agencies, tours, airport shops",
  shopping: "Clothes, shoes, sports shops, electronics, department stores, online marketplaces, gift shops, general retail",
  home: "Furniture, homeware, garden centres, DIY, cleaning, rent, home repairs",
  bills: "Utilities, phone and mobile top-ups, internet, insurance",
  subscriptions: "Recurring digital services and memberships: streaming, apps, cloud and developer services, AI tools, domains, accounting services",
  health: "Pharmacies (farmacia, Dr Max), doctors, dentists, therapy, opticians, gyms and sport centres",
  leisure: "Events, concerts, culture, cable cars and attractions, photo booths, hobbies, games, books",
  personal_care: "Hairdressers, barbers, beauty, cosmetics, toiletries",
  taxes_government: "Tax payments, government fees, licences, fines, municipal parking permits",
  gifts_donations: "Charities, donations, gifts",
  people: "Payments to a private person other than the account holder",
  transfers: "Money moved to another account of the account holder, at this or another bank or money service",
  other: "Spending that fits none of the above",
} as const;

export type SpendingCategory = keyof typeof SPENDING_CATEGORIES;
const SPENDING_CATEGORY_IDS = Object.keys(SPENDING_CATEGORIES) as [SpendingCategory, ...SpendingCategory[]];
export const spendingCategorySchema = z.enum(SPENDING_CATEGORY_IDS);

/** Options for the money a payee sends, with the criteria the model sees. Payees with income only. */
export const INCOME_CATEGORIES = {
  work: "Salary, wages and bonuses from an employer, and clients paying for work or invoices",
  family: "Money from relatives: parents, grandparents, siblings, a partner",
  people: "Money from friends and other private people that is not paying back their share of something",
  interest: "Interest, dividends and returns from savings or investments",
  sales: "Money from selling things: second-hand marketplaces (Vinted, eBay, Wallapop) or private buyers",
  government: "Tax refunds, benefits, grants, state pensions and other public bodies",
  money_back: "Cashback, rewards, referral and sign-up bonuses from a bank or app, and a private person paying back their share of something the account holder paid for",
  transfers: "Money from another account of the account holder, at this or another bank or money service",
  other_income: "Income that fits none of the above",
} as const;

export type IncomeCategory = keyof typeof INCOME_CATEGORIES;
const INCOME_CATEGORY_IDS = Object.keys(INCOME_CATEGORIES) as [IncomeCategory, ...IncomeCategory[]];
export const incomeCategorySchema = z.enum(INCOME_CATEGORY_IDS);
/** A category a payee can be given, in either list: which list is checked against the direction asked. */
export const payeeChoiceSchema = z.union([spendingCategorySchema, incomeCategorySchema]);

/** Every category a transaction can have: spending, income (people and transfers are both), fees, cash, or none yet. */
type AnyCategory = SpendingCategory | IncomeCategory | "fees" | "cash" | "uncategorised";
// people and transfers are in both lists.
export const categorySchema = z.enum(distinct([...SPENDING_CATEGORY_IDS, ...INCOME_CATEGORY_IDS, "fees", "cash", "uncategorised"]) as
  [AnyCategory, ...AnyCategory[]]);
export type Category = z.infer<typeof categorySchema>;
/** How a category is written for people: in breakdown labels, and so on the chart and in answers. */
export const CATEGORY_NAMES: Readonly<Record<Category, string>> = {
  groceries: "Groceries", eating_out: "Eating out", transport: "Transport", travel: "Travel",
  shopping: "Shopping", home: "Home", bills: "Bills", subscriptions: "Subscriptions", health: "Health",
  leisure: "Leisure", personal_care: "Personal care", taxes_government: "Taxes & government",
  gifts_donations: "Gifts & donations", people: "People", transfers: "Transfers", other: "Other",
  work: "Work", family: "Family", interest: "Interest", sales: "Sales", government: "Government",
  money_back: "Money back", other_income: "Other income", fees: "Fees", cash: "Cash", uncategorised: "Uncategorised",
};
export const categorySourceSchema = z.enum(["model", "you", "kind"])
  .describe("model: the Workers AI decision model; you: set by the owner; kind: follows from the kind (fees, cash, transfers between own accounts); for money_back, from the bank's cashback wording while no income category of the payee applies");
export type CategorySource = z.infer<typeof categorySourceSchema>;
/** Who decided a payee's category or same-payee answer: the model or the owner. */
export const decidedBySchema = categorySourceSchema.exclude(["kind"]);

/** Which of a payee's two categories: for the money paid to it (out) or the money it sends (in). */
export const categoryDirectionSchema = z.enum(["out", "in"]);
export type CategoryDirection = z.infer<typeof categoryDirectionSchema>;

/** The list for a transaction's money: out (spending) for a debit, in (income) for a credit. */
export function directionOf(transaction: { direction: "debit" | "credit" }): CategoryDirection {
  return transaction.direction === "debit" ? "out" : "in";
}

/** Bump when the spending list, its criteria or the model change: every spending decision of the model is then made again. */
export const CATEGORY_VERSION = 3;
/** The same for the income list: its decisions are made again apart from the spending ones. */
export const INCOME_CATEGORY_VERSION = 1;
/** Model answers below this confidence show as uncategorised (set from the first review run). */
export const CONFIDENCE_THRESHOLD = 0.35;
/** An answer that changes a kind (KIND_EFFECTS) moves money out of the totals, so it needs more confidence. */
export const KIND_CHANGE_THRESHOLD = 0.5;

/** The kind a decided category gives the money it covers, per list; any other category only labels it. */
const KIND_EFFECTS: Readonly<Record<CategoryDirection, Readonly<Partial<Record<string, "internal_transfer" | "refund">>>>> = {
  // One of the owner's own accounts the rules could not recognise.
  out: { transfers: "internal_transfer" },
  // Money back (cashback, rewards, a share paid back) offsets spending and is never income.
  in: { transfers: "internal_transfer", money_back: "refund" },
};
const KIND_CHANGING: ReadonlySet<string> = new Set([...Object.keys(KIND_EFFECTS.out), ...Object.keys(KIND_EFFECTS.in)]);

/** One web search result as the model sees it. */
export interface WebResult {
  title: string;
  description: string;
}

interface StoredCategory<C extends string> {
  payeeKey: string;
  category: C;
  decidedAt: number;
  /** What a web search for the payee's name found (empty: nothing). Kept, so a payee is searched once. */
  web?: WebResult[];
}

/** The owner's own answer: always applies, and is never decided again. */
export interface OwnerCategory<C extends string = SpendingCategory> extends StoredCategory<C> {
  source: "you";
}

/** The model's answer: applies once confident enough, and is decided again when it goes stale. */
export interface ModelCategory<C extends string = SpendingCategory> extends StoredCategory<C> {
  source: "model";
  confidence: number;
  probabilities: Record<string, number>;
  /** The CATEGORY_VERSION (or INCOME_CATEGORY_VERSION) it was decided under: decided again when that changes. */
  version: number;
  /** How many transactions the decision was based on: decided again once that doubles. */
  basedOnTransactions: number;
  /** The AI Gateway log of the model's answer: the owner's correction is sent there as feedback. */
  logId?: string;
}

/** What is stored per payee (sealed): its spending category by default, or with IncomeCategory its income category. */
export type PayeeCategory<C extends string = SpendingCategory> = OwnerCategory<C> | ModelCategory<C>;
/** A payee's income category as stored. */
export type IncomeDecision = PayeeCategory<IncomeCategory>;

const webResultSchema = z.object({ title: z.string(), description: z.string() });

/**
 * A stored row as read back: checked, because rows outlive the code that wrote them (an
 * owner's category stays when the list changes). Extra fields from older versions are dropped.
 */
function storedDecisionSchema<C extends string>(category: z.ZodType<C>) {
  const shape = { payeeKey: z.string(), category, decidedAt: z.number(), web: z.array(webResultSchema).exactOptional() };
  return z.discriminatedUnion("source", [
    z.object({ ...shape, source: z.literal("you") }),
    z.object({
      ...shape,
      source: z.literal("model"),
      confidence: z.number(),
      probabilities: z.record(z.string(), z.number()),
      version: z.number(),
      basedOnTransactions: z.number(),
      logId: z.string().exactOptional(),
    }),
  ]);
}

export const payeeCategorySchema = storedDecisionSchema(spendingCategorySchema) satisfies z.ZodType<PayeeCategory>;
export const payeeIncomeCategorySchema = storedDecisionSchema(incomeCategorySchema) satisfies z.ZodType<IncomeDecision>;

/** The category that applies, or undefined when the model was not sure enough. */
export function decided<C extends string>(entry: PayeeCategory<C> | undefined): C | undefined {
  if (entry === undefined) return undefined;
  if (entry.source === "you") return entry.category;
  const needed = KIND_CHANGING.has(entry.category) ? KIND_CHANGE_THRESHOLD : CONFIDENCE_THRESHOLD;
  return entry.confidence >= needed ? entry.category : undefined;
}

/** The categories of each list: spending (out) and income (in). */
export interface CategoryOf {
  out: SpendingCategory;
  in: IncomeCategory;
}

/** Every stored category decision, as stored, keyed by payee key, per list: decided() gives what applies. */
export interface CategoryDecisions {
  /** Spending categories: for money paid to the payee. */
  out: ReadonlyMap<string, PayeeCategory>;
  /** Income categories: for money the payee sends. */
  in: ReadonlyMap<string, IncomeDecision>;
}

export const NO_DECISIONS: CategoryDecisions = { out: new Map(), in: new Map() };

/**
 * The decisions as merged payees count them. A payee the owner set no category for takes the
 * newest one the owner set on a name that counts under it, so a merge (the owner's or the
 * model's) keeps the owner's answer, and undoing the merge gives the name its own back. The
 * names' model answers are not carried over: the model is asked about the payee itself.
 */
export function mergedDecisions(categories: CategoryDecisions, samePayees: SamePayees): CategoryDecisions {
  return { out: foldOwners(categories.out, samePayees), in: foldOwners(categories.in, samePayees) };
}

function foldOwners<T extends PayeeCategory<Category>>(decisions: ReadonlyMap<string, T>, samePayees: SamePayees): ReadonlyMap<string, T> {
  let folded: Map<string, T> | undefined;
  for (const [key, entry] of decisions) {
    if (entry.source !== "you" || !samePayees.isMerged(key)) continue;
    const head = samePayees.headOf(key);
    if (decisions.get(head)?.source === "you") continue;
    const carried = folded?.get(head);
    if (carried?.source === "you" && carried.decidedAt >= entry.decidedAt) continue;
    folded ??= new Map(decisions);
    folded.set(head, { ...entry, payeeKey: head });
  }
  return folded ?? decisions;
}

/** The category that governs a transaction, the list it is from, and who decided it. */
type Governing = { direction: CategoryDirection; category: Category; source: CategorySource };

/** A payee's stored decision in one list, if it has one. */
function storedIn(list: CategoryDirection, payeeKey: string, categories: CategoryDecisions): PayeeCategory<Category> | undefined {
  return list === "out" ? categories.out.get(payeeKey) : categories.in.get(payeeKey);
}

/**
 * The category that governs a transaction, for its kind, its label and transfer pairing alike;
 * undefined while none applies, when its own list would decide it. Its own list's decision
 * applies (the spending category for money out, the income category for money in), with two
 * exceptions:
 *
 * - The owner's "transfers" in the other list says the payee is one of their own accounts,
 *   whichever way the money goes, so it governs unless the owner set this list too. The model's
 *   answers never cross lists.
 * - Money in that the bank calls cashback is money_back (source kind) while no income decision
 *   applies (none, or the model too unsure) and the owner's transfers in the spending list does
 *   not govern it, so it is a refund from the first sync.
 */
function governingDecision(item: AnalyzedTransaction, categories: CategoryDecisions): Governing | undefined {
  const ownList = directionOf(item.transaction);
  const own = applied(storedIn(ownList, item.payee.key, categories));
  if (own?.source === "you") return { direction: ownList, ...own };
  const other = otherListGoverns(ownList, item.payee.key, categories);
  if (other !== undefined) return other;
  if (own !== undefined) return { direction: ownList, ...own };
  if (ownList === "in" && describesMoneyBack(item.transaction)) return { direction: "in", category: "money_back", source: "kind" };
  return undefined;
}

/**
 * The owner's "transfers" in the other list, when it decides `list`'s money for the payee: the
 * owner did not set `list` too. While it does, no answer of the model in `list` can apply.
 */
function otherListGoverns(list: CategoryDirection, payeeKey: string, categories: CategoryDecisions): Governing | undefined {
  if (storedIn(list, payeeKey, categories)?.source === "you") return undefined;
  const otherList = list === "out" ? "in" : "out";
  const other = applied(storedIn(otherList, payeeKey, categories));
  return other?.source === "you" && other.category === "transfers" ? { direction: otherList, ...other } : undefined;
}

/** True when the bank's own words call the money cashback (MONEY_BACK_WORDING). */
function describesMoneyBack(transaction: AnalyzedTransaction["transaction"]): boolean {
  const text = [transaction.description, transaction.counterparty, transaction.bankTransactionDescription, transaction.bankTransactionCode]
    .filter((part): part is string => part !== undefined)
    .join(" ");
  return matchesAny(MONEY_BACK_WORDING, text) !== undefined;
}

/**
 * True when something surer than the model says the money is not a move between the owner's own
 * accounts, so it is never paired as one: the owner's own category other than "transfers", or the
 * bank's cashback wording.
 */
export function saysNotOwnMoney(item: AnalyzedTransaction, categories: CategoryDecisions): boolean {
  const governing = governingDecision(item, categories);
  return governing !== undefined && governing.source !== "model" && governing.category !== "transfers";
}

/**
 * True when the owner's own income category governs money in and changes no kind (anything but
 * money_back or transfers): the owner says it is income, so it is never taken for a refund.
 */
export function ownerSaysIncome(item: AnalyzedTransaction, categories: CategoryDecisions): boolean {
  const governing = governingDecision(item, categories);
  return governing?.direction === "in" && governing.source === "you" && kindEffect(governing) === undefined;
}

/** The kind the governing category gives a transaction, if it changes it (KIND_EFFECTS). */
function kindEffect({ direction, category }: Governing): "internal_transfer" | "refund" | undefined {
  return KIND_EFFECTS[direction][category];
}

/**
 * Changes the kind of money to and from payees whose governing category says what the rules
 * could not see (KIND_EFFECTS): money to or from one of the owner's own accounts becomes an
 * internal transfer, and money back a refund. Runs before refunds are found.
 */
export function applyKindDecisions(items: AnalyzedTransaction[], categories: CategoryDecisions): void {
  for (const item of items) {
    if (item.kind !== "spending" && item.kind !== "income") continue;
    const governing = governingDecision(item, categories);
    if (governing === undefined) continue;
    const kind = kindEffect(governing);
    if (kind === undefined) continue;
    const { direction, category, source } = governing;
    const list = `this payee${direction === "in" ? "'s income" : ""} in ${category.replaceAll("_", " ")}`;
    item.kind = kind;
    item.kindReason = source === "kind"
      ? "the bank calls it cashback: money back on spending, not income"
      : `${source === "you" ? "you put" : "the category model put"} ${list}: ${kind === "refund"
        ? "cashback, a reward or a share paid back, not income"
        : `money moved ${item.transaction.direction === "debit" ? "to" : "from"} one of your own accounts`}`;
  }
}

/** Gives every transaction its category and where it came from. */
export function labelCategories(items: AnalyzedTransaction[], categories: CategoryDecisions): void {
  for (const item of items) {
    const labelled = categoryFor(item, categories);
    item.category = labelled.category;
    item.categoryList = labelled.list;
    if (labelled.source === undefined) delete item.categorySource;
    else item.categorySource = labelled.source;
  }
}

/** The category a stored decision applies, with who decided it; undefined while none applies (undecided, or the model was unsure). */
export function applied<C extends string>(entry: PayeeCategory<C> | undefined): { category: C; source: "model" | "you" } | undefined {
  const category = decided(entry);
  return category === undefined || entry === undefined ? undefined : { category, source: entry.source };
}

/** A category, who decided it, and the payee list whose decision gives it (or would, once set). */
type Labelled = { category: Category; source?: CategorySource; list: CategoryDirection };

/** One transaction's category: from its kind, or from its payee's decisions. Every kind is listed. */
function categoryFor(item: AnalyzedTransaction, categories: CategoryDecisions): Labelled {
  const own = directionOf(item.transaction);
  switch (item.kind) {
    case "fee": return { category: "fees", source: "kind", list: own };
    case "cash_withdrawal": return { category: "cash", source: "kind", list: own };
    case "spending":
    case "income":
    case "internal_transfer": {
      const governing = governingDecision(item, categories);
      const labelled: Labelled = governing === undefined
        ? { category: "uncategorised", list: own }
        : { category: governing.category, source: governing.source, list: governing.direction };
      // A transfer found by the model or by you says so; one found by the rules is the kind's.
      return item.kind !== "internal_transfer" || labelled.category === "transfers"
        ? labelled
        : { category: "transfers", source: "kind", list: labelled.list };
    }
    // Under the shop's spending category; money back from a payee with none that applies counts as money_back.
    case "refund": {
      const shop = applied(categories.out.get(item.payee.key));
      if (shop !== undefined) return { ...shop, list: "out" };
      const governing = governingDecision(item, categories);
      return governing?.category === "money_back"
        ? { category: "money_back", source: governing.source, list: "in" }
        : { category: "uncategorised", list: "out" };
    }
    default: {
      const unhandled: never = item.kind;
      throw new Error(`No category for kind ${String(unhandled)}`);
    }
  }
}

/**
 * How a payee reads in one list (`items`: the transactions that list holds, payeesOf), as its
 * transactions are labelled. The model's own answer in the list is always shown. What applies is
 * what governs every one of those transactions: the list's own decision, the owner's transfers set
 * in the other list (fromList says so), or money_back from cashback wording (source kind). When
 * the transactions differ, as when only some of the money says cashback, the list's own decision.
 */
export function describePayee(
  direction: CategoryDirection,
  payeeKey: string,
  items: readonly AnalyzedTransaction[],
  categories: CategoryDecisions,
): ReturnType<typeof describeDecision> & { fromList?: CategoryDirection } {
  const described = describeDecision(categories[direction].get(payeeKey));
  const [first, ...rest] = items.map((item) => governingDecision(item, categories));
  const same = first !== undefined &&
    rest.every((other) => other?.direction === first.direction && other.category === first.category && other.source === first.source);
  if (!same) return described;
  return {
    ...described,
    category: first.category,
    source: first.source,
    ...(first.direction === direction ? {} : { fromList: first.direction }),
  };
}

/** How a stored decision reads to the owner: what applies, and the model's own answer. */
function describeDecision(entry: PayeeCategory<Category> | undefined): {
  category: Category;
  source?: CategorySource;
  modelChoice?: Category;
  confidence?: number;
  alternatives?: Record<string, number>;
} {
  const applies = applied(entry);
  const alternatives = Object.entries(entry?.source === "model" ? entry.probabilities : {})
    .filter(([option, probability]) => option !== entry?.category && probability >= 0.1);
  return {
    category: applies?.category ?? "uncategorised",
    ...(applies === undefined ? {} : { source: applies.source }),
    ...(entry?.source === "model" ? { modelChoice: entry.category } : {}),
    ...(entry?.source === "model" ? { confidence: entry.confidence } : {}),
    ...(alternatives.length === 0 ? {} : { alternatives: Object.fromEntries(alternatives) }),
  };
}

/** What the model sees about one payee: facts from the stored history, no identifiers. */
export interface PayeeContext {
  payee: string;
  descriptions: string[];
  bankTypes: string[];
  bankCodes: string[];
  providerTypes: string[];
  /** out: a spending payee; in: an income payee; "in and out" when money also went the other way. */
  direction: "out" | "in" | "in and out";
  transactions: number;
  typicalAmounts: string[];
  originalCurrencies: string[];
  banks: string[];
  firstDate: string;
  lastDate: string;
  accountHolders: string[];
  /** Web search results for the payee's name, when the model needed them. */
  web?: WebResult[];
}

/**
 * Whether the payee's name may be searched on the web: only when it was paid by card, so it
 * is a merchant. Transfers can go to people, and people's names are never searched.
 */
export function searchable(context: PayeeContext): boolean {
  return [...context.bankCodes, ...context.bankTypes, ...context.providerTypes].some((type) => matchesAny(CARD_PAYMENT_TYPES, type) !== undefined) ||
    context.descriptions.some((description) => matchesAny(CARD_WORDING, description) !== undefined);
}

const MAX_DESCRIPTIONS = 5;
const MAX_DESCRIPTION_LENGTH = 140;

/**
 * The payees of one category list, each with the transactions that list decides, keyed by payee
 * key. Kinds come from the rules (`ruleKind`), so a payee its category moved to transfers or
 * refunds stays listed and can be decided again.
 *
 * - out: every payee paid by the rules.
 * - in: every payee that sends income by the rules and still does after refunds are found
 *   (money back from a shop just paid is a refund, not income), or whose income category or
 *   cashback wording changed its kind.
 */
export function payeesOf(
  direction: CategoryDirection,
  items: readonly AnalyzedTransaction[],
  categories: CategoryDecisions,
): Map<string, AnalyzedTransaction[]> {
  const listed = direction === "out"
    ? (item: AnalyzedTransaction) => item.ruleKind === "spending"
    : (item: AnalyzedTransaction) => item.ruleKind === "income" && (item.kind === "income" || changedByIncome(item, categories));
  return groupBy(items.filter((item) => item.payee.key !== UNKNOWN_PAYEE_KEY && listed(item)), ({ payee }) => payee.key);
}

function changedByIncome(item: AnalyzedTransaction, categories: CategoryDecisions): boolean {
  const governing = governingDecision(item, categories);
  return governing?.direction === "in" && kindEffect(governing) !== undefined;
}

/** What the model is told about every payee of one category list (payeesOf), keyed by payee key. */
export function payeeContexts(
  direction: CategoryDirection,
  items: readonly AnalyzedTransaction[],
  accounts: readonly AccountSummary[],
  categories: CategoryDecisions,
): Map<string, PayeeContext> {
  const bankOf = new Map(accounts.map((account) => [account.accountId, `${account.institution} (${account.country})`]));
  const holders = distinct(accounts.map(({ name }) => name));
  // Payees that also had money going the opposite way: to them for an income payee, from them for a spending one.
  const opposite = direction === "out" ? "credit" : "debit";
  const alsoOpposite = new Set(items.filter(({ transaction }) => transaction.direction === opposite).map(({ payee }) => payee.key));
  const contexts = new Map<string, PayeeContext>();
  for (const [key, payments] of payeesOf(direction, items, categories)) {
    const dates = payments.map(({ date }) => date).sort();
    contexts.set(key, {
      payee: payments.at(-1)!.payee.name,
      descriptions: distinct(payments.map(({ transaction }) => transaction.description))
        .map(cleanDescription).filter((value) => value.length > 0).slice(0, MAX_DESCRIPTIONS),
      bankTypes: distinct(payments.map(({ transaction }) => transaction.bankTransactionDescription)),
      bankCodes: distinct(payments.map(({ transaction }) => transaction.bankTransactionCode)),
      providerTypes: distinct(payments.map(({ transaction }) => transaction.providerTransactionCategory)),
      direction: alsoOpposite.has(key) ? "in and out" : direction,
      transactions: payments.length,
      typicalAmounts: typicalAmounts(payments),
      originalCurrencies: distinct(payments.map(({ transaction }) => transaction.originalCurrency)),
      banks: distinct(payments.map(({ transaction }) => bankOf.get(transaction.accountId))),
      firstDate: dates[0]!,
      lastDate: dates.at(-1)!,
      accountHolders: holders,
    });
  }
  return contexts;
}

/** The median amount per currency, as "12.30 EUR". */
function typicalAmounts(items: readonly AnalyzedTransaction[]): string[] {
  return [...groupBy(items, ({ transaction }) => transaction.currency)]
    .map(([currency, group]) => `${medianAmount(group.map(({ amount }) => amount)).toFixed(2)} ${currency}`);
}

/** Without card numbers, long reference numbers and extra spaces; shortened. */
function cleanDescription(description: string): string {
  return squeeze(description
    .replace(MASKED_CARD_IN_DESCRIPTION.pattern, "")
    .replace(/\b\d{9,}\b/g, ""), MAX_DESCRIPTION_LENGTH);
}

/** Single-spaced, trimmed and cut to `max` characters: text the model sees. */
export function squeeze(text: string, max: number): string {
  return text.replace(/\s+/g, " ").trim().slice(0, max);
}

/**
 * Payees of `list` whose category the model should (re)decide: never decided, decided under an
 * older category list (`version`: CATEGORY_VERSION, or INCOME_CATEGORY_VERSION for income), or
 * decided on less than half the transactions there are now. Never asked: a payee the owner
 * decided in this list, or whose money in it the owner's transfers in the other list decides, as
 * no answer could apply. Most transactions first, so the busiest payees are decided first when a
 * run is capped.
 */
export function payeesDue(
  list: CategoryDirection,
  contexts: ReadonlyMap<string, PayeeContext>,
  categories: CategoryDecisions,
  version: number,
): string[] {
  const stored: ReadonlyMap<string, PayeeCategory<Category>> = categories[list];
  return [...contexts]
    .filter(([key, context]) => {
      const entry = stored.get(key);
      if (entry?.source === "you" || otherListGoverns(list, key, categories) !== undefined) return false;
      if (entry === undefined) return true;
      return entry.version !== version || context.transactions >= entry.basedOnTransactions * 2;
    })
    .sort(([, left], [, right]) => right.transactions - left.transactions)
    .map(([key]) => key);
}
