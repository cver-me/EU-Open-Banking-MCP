import type Decimal from "decimal.js";
import { z } from "zod";
import { countedStatusSchema, resolveSpendingDate, type AccountSummary, type Transaction } from "../finance";
import { groupBy, sameItems } from "../lib/collections";
import { dayNumber, differenceInDays } from "../lib/dates";
import { Money } from "../lib/money";
import {
  applyKindDecisions, directionOf, labelCategories, NO_DECISIONS, ownerSaysIncome, saysNotOwnMoney,
  type Category, type CategoryDecisions, type CategoryDirection, type CategorySource,
} from "./categories";
import { nameWords, namesParty, payeeKey, payeeOf, UNKNOWN_PAYEE_KEY, type Payee } from "./payee";
import { SamePayees } from "./same-payees";
import {
  CARD_PAYMENT_CODE, CASH_WORDING, FEE_NOTE_WORDING, FEE_WORDING, JOINT_ACCOUNT_JOINERS, matchesAny, OWN_MONEY_WORDING, REFUND_SHOP_WORDING, REFUND_WORDING,
} from "./wording";

export const transactionKindSchema = z.enum([
  "spending",
  "income",
  "internal_transfer",
  "refund",
  "fee",
  "cash_withdrawal",
]);
export type TransactionKind = z.infer<typeof transactionKindSchema>;

/** Kinds that count as money going out to someone else. */
export const OUTGOING_KINDS: ReadonlySet<TransactionKind> = new Set(["spending", "fee", "cash_withdrawal"]);

/** A transaction with the facts every analysis needs, worked out once. */
export interface AnalyzedTransaction {
  transaction: Transaction;
  /** The payee it counts under: after same-payee decisions, and for a refund naming no shop, the payment's. */
  payee: Payee;
  /** The payee as the bank named it (payeeOf), before any decision or refund matching. */
  bankPayee: Payee;
  kind: TransactionKind;
  /**
   * The kind after the rules and transfer pairing, before category decisions and
   * findRefunds (a refund found by its payee has ruleKind income; one the bank calls a refund,
   * refund). It decides which payees the category model is
   * asked about, so a payee moved to transfers is still decided again.
   */
  ruleKind: TransactionKind;
  /** Short reason for the kind, so an agent can see why and overrule it. */
  kindReason: string;
  /** Spending or income category, as its kind and its payee's decisions give it: uncategorised while undecided. */
  category: Category;
  /** Where the category came from; absent while uncategorised. */
  categorySource?: CategorySource;
  /** The payee category list that decides the category: out (spending) or in (income). */
  categoryList: CategoryDirection;
  /** Date used to place the transaction in a period. */
  date: string;
  /** True when the date is a booking or value date standing in for the transaction date. */
  dateInferred: boolean;
  amount: Decimal;
  /** A payment given back in full by a later refund (findRefunds). */
  refunded?: true;
  /** The other side of a move between two connected accounts, when both sides are found (linkTransfers). */
  transferWith?: AnalyzedTransaction;
  /** The owner's own note on it, added by the stored reads (never by the analysis): it changes no label. */
  note?: string;
}

/** How many days apart a transfer's two sides can be dated: a few banking days, over a weekend. */
const TRANSFER_MATCH_DAYS = 4;
/** A move between a bank's own pockets and accounts books at once: the same day, or the next. */
const POCKET_MATCH_DAYS = 1;
/** The most a transfer can lose on the way, as a share of what was sent: a bank's fee. */
const TRANSFER_FEE_SHARE = 0.01;
/**
 * How far back a credit looks for an earlier payment to its payee (making it a refund) and for
 * the payment it gives back. Analyses read this far before their range (operations/common.ts).
 */
export const REFUND_LOOKBACK_DAYS = 90;

/** Currency and amount: what a refund and the payment it gives back share. */
function amountKey(item: AnalyzedTransaction): string {
  return `${item.transaction.currency} ${item.amount.toString()}`;
}

/** True when `refund` comes no earlier than `payment` and within REFUND_LOOKBACK_DAYS of it. */
function withinRefundWindow(payment: AnalyzedTransaction, refund: AnalyzedTransaction): boolean {
  const days = differenceInDays(payment.date, refund.date);
  return days >= 0 && days <= REFUND_LOOKBACK_DAYS;
}

/**
 * Why the analysis leaves a record out, if it does. unknownStatus and missingDate are counted as
 * skipped, so answers can say they are incomplete; the rest are not money that moved.
 */
export function leftOut(transaction: Transaction): "unknownStatus" | "missingDate" | "notMoney" | undefined {
  if (transaction.status === "other") return "unknownStatus";
  if (!countedStatusSchema.safeParse(transaction.status).success) return "notMoney";
  if (new Money(transaction.amount).isZero()) return "notMoney";
  if (resolveSpendingDate(transaction).effectiveDate === undefined) return "missingDate";
  return undefined;
}

/**
 * Labels transactions across all the user's accounts. Internal transfers are found by a
 * counterparty that is the holder of one of the accounts, by the bank's own wording for its
 * accounts and pots, and by finding both sides of a move between two connected accounts
 * (linkTransfers), which also links them.
 *
 * A payee decided to be another under a different name counts as that one (`samePayees`).
 * Every transaction also gets a category from `categories` (stored per payee: spending and
 * income; empty: none decided yet). A payee's "transfers" moves the money its list governs (both
 * ways for the owner's) to internal transfers, and income governed by "money_back" (or cashback
 * wording) becomes refunds (applyKindDecisions).
 *
 * Refunds are found and matched to the payments they give back (findRefunds): a matched payment
 * is marked `refunded`, and a refund naming no shop counts under the payment's payee.
 *
 * Transactions with no usable date or a zero amount, and cancelled, rejected,
 * scheduled or unknown-status records, are left out: they are not money that moved.
 */
export function analyzeTransactions(
  transactions: readonly Transaction[],
  accounts: readonly AccountSummary[],
  categories: CategoryDecisions = NO_DECISIONS,
  samePayees: SamePayees = new SamePayees(),
): { analyzed: AnalyzedTransaction[]; skipped: { missingDate: number; unknownStatus: number } } {
  const skipped = { missingDate: 0, unknownStatus: 0 };
  const holders = holderNames(accounts);
  const bankOf = connectedBanks(accounts);
  const sides = new Map<AnalyzedTransaction, Side>();

  const analyzed: AnalyzedTransaction[] = [];
  for (const transaction of transactions) {
    const left = leftOut(transaction);
    if (left === "unknownStatus" || left === "missingDate") skipped[left] += 1;
    if (left !== undefined) continue;
    const amount = new Money(transaction.amount);
    const resolved = resolveSpendingDate(transaction);
    if (resolved.effectiveDate === undefined) continue;
    const named = payeeOf(transaction);
    const bankPayee = refundShop(transaction, named, holders) ?? named;
    const payee = samePayees.resolve(bankPayee);
    const bank = bankOf(transaction.accountId);
    const holder = matchHolder(payee, holders);
    const own = holder === undefined ? ownMoneyWording(transaction) : undefined;
    const { kind, reason } = kindFromWording(transaction, holder, own, bank.key);
    const item: AnalyzedTransaction = {
      transaction,
      payee,
      bankPayee,
      kind,
      ruleKind: kind,
      kindReason: reason,
      category: "uncategorised",
      categoryList: directionOf(transaction),
      date: resolved.effectiveDate,
      dateInferred: resolved.inferred,
      amount,
    };
    analyzed.push(item);
    sides.set(item, sideOf(transaction, payee, holder, own, holders, bank));
  }

  linkTransfers(analyzed, sides, categories, bankOf);
  for (const item of analyzed) item.ruleKind = item.kind;
  applyKindDecisions(analyzed, categories);
  findRefunds(analyzed, holders, categories);
  labelCategories(analyzed, categories);
  analyzed.sort((left, right) => left.date.localeCompare(right.date));
  return { analyzed, skipped };
}

/** The bank of a connected account: its name, its payee key, and the keys of the owner's other banks. */
interface Bank {
  readonly name: string;
  readonly key: string | undefined;
  readonly others: readonly string[];
}

/** Each connected account's bank, worked out once; an account not connected has every bank as another. */
function connectedBanks(accounts: readonly AccountSummary[]): (accountId: string) => Bank {
  const keys = [...new Set(accounts.map(({ institution }) => payeeKey(institution)))].filter((key) => key.length > 0);
  const banks = new Map(accounts.map(({ accountId, institution }): [string, Bank] => {
    const key = payeeKey(institution);
    return [accountId, { name: institution, key, others: keys.filter((other) => other !== key) }];
  }));
  const notConnected: Bank = { name: "other", key: undefined, others: keys };
  return (accountId) => banks.get(accountId) ?? notConnected;
}

/**
 * What a record says about who is on its other side, which decides what it can be paired with
 * (linkTransfers):
 *
 * - **holder**: the owner by their full name, or a joint account in it. Own money wherever it went.
 * - **bankWording**: the bank's own words for a move between its accounts. Own money, and the
 *   other side is at the same bank.
 * - **hint**: part of the owner's name ("JANE", as some banks cut it), or another bank of
 *   theirs (a card top-up "PRESSO REVOLUT"). Not proof alone: a relative shares a surname, and a
 *   bank can be paid for other things. Own money once the other side shows up.
 * - **other**: someone else by name. Never one side of a transfer, whatever the amounts.
 * - **unnamed**: no one named.
 */
type Side = "holder" | "bankWording" | "hint" | "other" | "unnamed";
/** A side that can pair: any but `other`. */
type PairingSide = Exclude<Side, "other">;

type OwnMoneyRule = (typeof OWN_MONEY_WORDING)[number];

/**
 * The kind the record's own words give it. `holder` is matchHolder's answer for its payee, and
 * `own` the bank's own-money wording it matches, looked for only when it names no holder.
 */
function kindFromWording(
  transaction: Transaction,
  holder: HolderMatch | undefined,
  own: OwnMoneyRule | undefined,
  bankKey: string | undefined,
): { kind: TransactionKind; reason: string } {
  const text = [transaction.description, transaction.counterparty, transaction.bankTransactionDescription]
    .filter((part): part is string => part !== undefined)
    .join(" ");
  // Some banks name the cardholder on a card refund, not the shop (Revolut: "CARD_REFUND" from
  // the owner; findRefunds finds the shop). From the holder or a joint account, only the bank's
  // own transaction code or type says so: "Rimborso spese" written on a transfer from one of the
  // owner's accounts is a transfer. From anyone else, the description counts too.
  const bankType = bankTypeOf(transaction);
  const refund = transaction.direction === "credit"
    ? matchesAny(REFUND_WORDING, holder === undefined ? `${text} ${bankType}` : bankType)
    : undefined;
  if (refund !== undefined) return { kind: "refund", reason: `the bank describes a refund or reversal (${refund.source} wording)` };

  if (holder === "self") {
    return { kind: "internal_transfer", reason: "the other party is the holder of one of your connected accounts" };
  }
  if (holder === "joint") {
    return { kind: "internal_transfer", reason: "the other party is a joint account in your name and someone else's" };
  }
  if (own !== undefined) return { kind: "internal_transfer", reason: `${own.reason} (${own.source} wording)` };

  if (transaction.direction === "debit") {
    // The bank's own code beats wording (CARD_PAYMENT_CODE).
    const cash = isCardPayment(transaction) ? undefined : matchesAny(CASH_WORDING, text);
    if (cash !== undefined) return { kind: "cash_withdrawal", reason: `the bank describes a cash withdrawal (${cash.source} wording)` };
    // A fee is taken by the account's own bank: no other party, or the bank itself. With
    // anyone else on the other side the same words are their price ("TfL contactless
    // charge", "delivery fee"), which is spending.
    const fee = matchesAny(FEE_WORDING, withoutFeeNote(text));
    if (fee !== undefined && takenByOwnBank(transaction, bankKey)) {
      return { kind: "fee", reason: `the bank describes a fee, charge or interest (${fee.source} wording)` };
    }
    return { kind: "spending", reason: "money paid to someone else" };
  }
  return { kind: "income", reason: "money received from someone else" };
}

function ownMoneyWording(transaction: Transaction): OwnMoneyRule | undefined {
  const description = transaction.description?.trim() ?? "";
  return OWN_MONEY_WORDING.find((rule) =>
    (rule.withoutCounterparty !== true || transaction.counterparty === undefined) && rule.pattern.test(description));
}

/** The bank's own code and type for the transaction, without its description. */
function bankTypeOf(transaction: Transaction): string {
  return [transaction.bankTransactionCode, transaction.bankTransactionDescription]
    .filter((part): part is string => part !== undefined)
    .join(" ");
}

/**
 * The shop of a card refund sent in the holder's name (Revolut: counterparty the cardholder,
 * description "Refund from <shop>"): the payee it counts under, whichever account it landed in.
 * Only when the bank's own code or type says refund, as for any refund from the holder
 * (kindFromWording): "Refund from dinner" on a transfer from one of the owner's accounts is theirs.
 */
function refundShop(transaction: Transaction, payee: Payee, holders: readonly HolderName[]): Payee | undefined {
  if (transaction.direction !== "credit" || matchHolder(payee, holders) === undefined) return undefined;
  if (matchesAny(REFUND_WORDING, bankTypeOf(transaction)) === undefined) return undefined;
  const description = transaction.description?.trim() ?? "";
  for (const { pattern } of REFUND_SHOP_WORDING) {
    const shop = pattern.exec(description)?.[1]?.trim();
    if (shop === undefined || shop === "") continue;
    const named = payeeOf({ description: shop });
    if (named.key !== UNKNOWN_PAYEE_KEY) return named;
  }
  return undefined;
}

/** The record's Side, from the same holder match and own-money wording its kind came from. */
function sideOf(
  transaction: Transaction,
  payee: Payee,
  holder: HolderMatch | undefined,
  own: OwnMoneyRule | undefined,
  holders: readonly HolderName[],
  bank: Bank,
): Side {
  if (holder !== undefined) return "holder";
  if (own !== undefined) return "bankWording";
  if (partOfHolder(payee, holders)) return "hint";
  if (bank.others.some((other) => keyContains(payee.key, other))) return "hint";
  return namesParty(transaction) ? "other" : "unnamed";
}

/** The bank's transaction code says card payment (CARD_PAYMENT_CODE). */
function isCardPayment(transaction: Transaction): boolean {
  return matchesAny(CARD_PAYMENT_CODE, transaction.bankTransactionCode ?? "") !== undefined;
}

/** The text without a bank's note of its own fee beside a price (FEE_NOTE_WORDING): the note does not make the payment a fee. */
function withoutFeeNote(text: string): string {
  return FEE_NOTE_WORDING.reduce((rest, { pattern }) => rest.replace(pattern, ""), text);
}

/** No other party on the transaction, or the other party is the account's own bank. */
function takenByOwnBank(transaction: Transaction, bankKey: string | undefined): boolean {
  if (transaction.counterparty === undefined) return true;
  return bankKey !== undefined && keyContains(payeeKey(transaction.counterparty), bankKey);
}

/** True when `part`, a payee key, is whole words of `key`: "revolut" in "presso revolut". */
function keyContains(key: string, part: string): boolean {
  return part.length > 0 && ` ${key} `.includes(` ${part} `);
}

/** An account holder's name as its words, sorted: banks write "Jane Example" or "EXAMPLE JANE". */
type HolderName = readonly string[];

function holderNames(accounts: readonly AccountSummary[]): HolderName[] {
  const keys = new Set(accounts.map(({ name }) => (name === undefined ? "" : payeeKey(name))).filter((key) => key.length >= 5));
  return [...keys].map(sortedWords);
}

function sortedWords(key: string): string[] {
  return nameWords(key).sort();
}

type HolderMatch = "self" | "joint";

/**
 * The account holder themselves, in any word order ("Jane Example", "EXAMPLE JANE"), or a joint
 * account that names them first and then someone else ("Jane Example & Sam Other"). Holder
 * names come from the banks; a name with any word not in the holder's ("EXAMPL", "Jane Other")
 * is someone else.
 */
function matchHolder(payee: Payee, holders: readonly HolderName[]): HolderMatch | undefined {
  const words = sortedWords(payee.key);
  if (holders.some((holder) => sameItems(words, holder))) return "self";
  const tokens = payee.name.toLocaleLowerCase().split(/\s+/);
  const joiner = tokens.findIndex((token, index) => index > 0 && JOINT_ACCOUNT_JOINERS.has(token));
  if (joiner > 0 && joiner < tokens.length - 1) {
    const first = sortedWords(payeeKey(tokens.slice(0, joiner).join(" ")));
    if (holders.some((holder) => sameItems(first, holder))) return "joint";
  }
  return undefined;
}

/** Only some of a holder's name's words ("JANE", as a bank cuts it): a hint, never proof. */
function partOfHolder(payee: Payee, holders: readonly HolderName[]): boolean {
  const words = sortedWords(payee.key);
  return holders.some((holder) => words.length < holder.length && words.every((word) => holder.includes(word)));
}

/** A possible transfer: a debit and a credit that could be one move's two sides. */
interface TransferCandidate {
  debit: AnalyzedTransaction;
  credit: AnalyzedTransaction;
  /** The bank gave the two sides, and nothing else, one reference: the surest sign. */
  sharedReference: boolean;
  /** What the two sides' names add up to (SIDE_STRENGTH). */
  strength: number;
  /** The same amount, not one a fee short. */
  exact: boolean;
  /** Days between the two sides. */
  gap: number;
  /** Both sides' dates, accounts and references: settles a tie, so record order never matters. */
  order: string;
}

/** What a side adds to a pair's strength; `other` never pairs. */
const SIDE_STRENGTH: Record<PairingSide, number> = { holder: 2, bankWording: 2, hint: 1, unnamed: 0 };

/**
 * Finds the two sides of moves between the owner's connected accounts and links them
 * (`transferWith`). A debit in one account and a credit in another, dated at most
 * TRANSFER_MATCH_DAYS apart, are one move when:
 *
 * - **They say so.** At least one side names the owner, their bank's own-money wording, or a
 *   hint of it (Side). Two records that name no one can share an amount by chance (a tax payment
 *   and a friend paying back), and neither may name someone else.
 * - **The amounts agree.** The same currency and amount; or, for a transfer to another bank
 *   naming the owner on both sides, the credit up to TRANSFER_FEE_SHARE less (a fee taken on the
 *   way); or, at one bank, the bank's own reference shared by just these two (a currency
 *   exchange: two currencies).
 * - **The banks fit.** A side known by its bank's wording pairs only within that bank, and on
 *   the same or next day (POCKET_MATCH_DAYS): "From Savings Vault" came from a pocket there,
 *   at once. A pocket that is not connected is no side: money into it and, days later, out of
 *   it are two moves, not one.
 * - **The owner has not said otherwise.** A side that is spending or income by the rules does
 *   not become a transfer when the owner gave its payee another category: theirs is the last
 *   word on what a payee is.
 *
 * Only spending, income and transfers pair: a refund, cash or a fee is never a transfer's side.
 * Each record pairs once, the strongest pairs first, then the closest in time, so two equal
 * credits go to the debit that names them best; ties go by date, account and reference, so the
 * order the records come in never changes a label. A side that was spending or income becomes a
 * transfer; one that already was keeps its reason.
 */
function linkTransfers(
  analyzed: AnalyzedTransaction[],
  sides: ReadonlyMap<AnalyzedTransaction, Side>,
  categories: CategoryDecisions,
  bankOf: (accountId: string) => Bank,
): void {
  const pairable = (item: AnalyzedTransaction): boolean =>
    sides.get(item) !== "other" &&
    (item.kind === "internal_transfer" ||
      (item.kind === (item.transaction.direction === "debit" ? "spending" : "income") && !saysNotOwnMoney(item, categories)));

  const candidates = [
    ...amountCandidates(analyzed.filter(pairable), sides, bankOf),
    ...referenceCandidates(analyzed, sides, pairable, bankOf),
  ].sort(strongestFirst);
  for (const { debit, credit } of candidates) {
    if (debit.transferWith !== undefined || credit.transferWith !== undefined) continue;
    debit.transferWith = credit;
    credit.transferWith = debit;
    if (debit.kind !== "internal_transfer") {
      debit.kind = "internal_transfer";
      debit.kindReason = `it arrives in your ${bankOf(credit.transaction.accountId).name} account: the other side of a move between your accounts`;
    }
    if (credit.kind !== "internal_transfer") {
      credit.kind = "internal_transfer";
      credit.kindReason = `it left your ${bankOf(debit.transaction.accountId).name} account: the other side of a move between your accounts`;
    }
  }
}

/** Debits and credits of one currency and amount, or a fee apart, that say they are one move. */
function amountCandidates(
  pairable: readonly AnalyzedTransaction[],
  sides: ReadonlyMap<AnalyzedTransaction, Side>,
  bankOf: (accountId: string) => Bank,
): TransferCandidate[] {
  const creditsByDay = groupBy(
    pairable.filter((item) => item.transaction.direction === "credit"),
    (item) => `${item.transaction.currency} ${dayNumber(item.date)}`,
  );
  const candidates: TransferCandidate[] = [];
  for (const debit of pairable) {
    if (debit.transaction.direction !== "debit") continue;
    const debitSide = sides.get(debit) as PairingSide;
    const debitBank = bankOf(debit.transaction.accountId).key;
    const day = dayNumber(debit.date);
    for (let offset = -TRANSFER_MATCH_DAYS; offset <= TRANSFER_MATCH_DAYS; offset += 1) {
      for (const credit of creditsByDay.get(`${debit.transaction.currency} ${day + offset}`) ?? []) {
        if (credit.transaction.accountId === debit.transaction.accountId) continue;
        const creditSide = sides.get(credit) as PairingSide;
        const withinBank = debitBank === bankOf(credit.transaction.accountId).key;
        if ((debitSide === "bankWording" || creditSide === "bankWording") && (!withinBank || Math.abs(offset) > POCKET_MATCH_DAYS)) continue;
        const strength = SIDE_STRENGTH[debitSide] + SIDE_STRENGTH[creditSide];
        if (strength === 0) continue;
        const exact = debit.amount.equals(credit.amount);
        // Only a transfer sent out to another bank, naming the owner on both sides, pays a fee on the way.
        const lessAFee = !exact && !withinBank && debitSide === "holder" && creditSide === "holder" &&
          credit.amount.lessThan(debit.amount) &&
          debit.amount.minus(credit.amount).lessThanOrEqualTo(debit.amount.times(TRANSFER_FEE_SHARE));
        if (!exact && !lessAFee) continue;
        candidates.push({ debit, credit, sharedReference: false, strength, exact, gap: Math.abs(offset), order: transferOrder(debit, credit) });
      }
    }
  }
  return candidates;
}

/** A reference the bank gives both sides of one move between its accounts, and nothing else. */
function referenceCandidates(
  analyzed: readonly AnalyzedTransaction[],
  sides: ReadonlyMap<AnalyzedTransaction, Side>,
  pairable: (item: AnalyzedTransaction) => boolean,
  bankOf: (accountId: string) => Bank,
): TransferCandidate[] {
  const isOwn = (item: AnalyzedTransaction): boolean => {
    const side = sides.get(item);
    return side === "holder" || side === "bankWording";
  };
  const byReference = groupBy(
    analyzed.filter((item) => (item.transaction.reference?.trim() ?? "") !== ""),
    (item) => `${bankOf(item.transaction.accountId).key} ${item.transaction.reference}`,
  );
  const candidates: TransferCandidate[] = [];
  for (const group of byReference.values()) {
    if (group.length !== 2 || !group.every((item) => isOwn(item) && pairable(item))) continue;
    const debit = group.find((item) => item.transaction.direction === "debit");
    const credit = group.find((item) => item.transaction.direction === "credit");
    if (debit === undefined || credit === undefined || debit.transaction.accountId === credit.transaction.accountId) continue;
    const gap = Math.abs(differenceInDays(debit.date, credit.date));
    if (gap > POCKET_MATCH_DAYS) continue;
    const strength = SIDE_STRENGTH[sides.get(debit) as PairingSide] + SIDE_STRENGTH[sides.get(credit) as PairingSide];
    candidates.push({ debit, credit, sharedReference: true, strength, exact: debit.amount.equals(credit.amount), gap, order: transferOrder(debit, credit) });
  }
  return candidates;
}

function transferOrder(debit: AnalyzedTransaction, credit: AnalyzedTransaction): string {
  return [debit.date, credit.date, debit.transaction.accountId, credit.transaction.accountId,
    debit.transaction.reference ?? "", credit.transaction.reference ?? ""].join("\u0000");
}

/** A shared reference first, then the stronger names, an exact amount, the closer dates, and order. */
function strongestFirst(left: TransferCandidate, right: TransferCandidate): number {
  return Number(right.sharedReference) - Number(left.sharedReference) ||
    right.strength - left.strength ||
    Number(right.exact) - Number(left.exact) ||
    left.gap - right.gap ||
    (left.order < right.order ? -1 : left.order > right.order ? 1 : 0);
}

/**
 * Refunds, in one pass after transfers are paired:
 *
 * - **Which credits are refunds.** Besides those the bank calls one (kindFromWording), a credit
 *   from a payee paid the same amount or more in the REFUND_LOOKBACK_DAYS before, unless the
 *   owner gave the payee an income category other than money_back: they say its money in is income
 *   (a partner or a parent who is also paid, say).
 * - **Which payment each gives back.** A refund of a payment's full amount and currency, paid in
 *   the REFUND_LOOKBACK_DAYS before, the most recent first, each payment once; the payment is
 *   marked `refunded`. A refund that names no shop (the owner, as some banks write card refunds,
 *   or no one) is matched in its own account; so is a card refund in the owner's name whose
 *   wording names a shop (refundShop) that no payment matches by name. A matched refund counts
 *   under the payment's payee, as the payment's bank wrote it. A partial
 *   refund matches nothing: the payment still cost money, and a looser match could name the
 *   wrong shop.
 *
 * Refunds count in the period they arrive, under their shop's category; payments stay as paid.
 */
function findRefunds(analyzed: AnalyzedTransaction[], holders: readonly HolderName[], categories: CategoryDecisions): void {
  const spending = analyzed.filter((item) => item.kind === "spending");
  const byPayee = groupBy(spending, (item) => `${item.payee.key} ${item.transaction.currency}`);
  for (const credit of analyzed) {
    if (credit.kind !== "income" || credit.payee.key === UNKNOWN_PAYEE_KEY || ownerSaysIncome(credit, categories)) continue;
    const earlier = byPayee.get(`${credit.payee.key} ${credit.transaction.currency}`) ?? [];
    if (earlier.some((debit) => withinRefundWindow(debit, credit) && debit.amount.greaterThanOrEqualTo(credit.amount))) {
      credit.kind = "refund";
      credit.kindReason = "money back from a payee you paid at least as much shortly before";
    }
  }

  const byAmount = groupBy(spending, amountKey);
  const refunds = analyzed.filter((item) => item.kind === "refund").sort((left, right) => left.date.localeCompare(right.date));
  for (const refund of refunds) {
    const noShop = refund.payee.key === UNKNOWN_PAYEE_KEY || matchHolder(refund.payee, holders) !== undefined;
    // A card refund in the holder's name whose wording names the shop (refundShop) may spell it
    // otherwise than the payment ("Amazon.de" for "Amazon"): then it is matched in its own account.
    const fromHolder = !noShop && matchHolder(payeeOf(refund.transaction), holders) !== undefined;
    const candidates = (byAmount.get(amountKey(refund)) ?? [])
      .filter((item) => item.refunded === undefined && withinRefundWindow(item, refund));
    const latest = (items: AnalyzedTransaction[]) =>
      items.reduce<AnalyzedTransaction | undefined>((found, item) => (found === undefined || item.date > found.date ? item : found), undefined);
    const inOwnAccount = () => latest(candidates.filter((item) => item.transaction.accountId === refund.transaction.accountId));
    const payment = noShop
      ? inOwnAccount()
      : latest(candidates.filter((item) => item.payee.key === refund.payee.key)) ?? (fromHolder ? inOwnAccount() : undefined);
    if (payment === undefined) continue;
    payment.refunded = true;
    const refundPayeeKey = refund.payee.key;
    refund.payee = payment.payee;
    if (noShop || payment.payee.key !== refundPayeeKey) {
      refund.kindReason = `${refund.kindReason}; it gives back a payment to ${payment.payee.name} of the same amount`;
    }
  }
}
