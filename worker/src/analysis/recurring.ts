import type Decimal from "decimal.js";
import { z } from "zod";
import { accountIdSchema, nonNegativeDecimalAmountSchema } from "../finance";
import { addDays, differenceInDays } from "../lib/dates";
import { groupBy } from "../lib/collections";
import { formatAmount, medianAmount, Money } from "../lib/money";
import { directionOf, type Category } from "./categories";
import { transactionKindSchema, type AnalyzedTransaction, type TransactionKind } from "./classify";
import { UNKNOWN_PAYEE_KEY } from "./payee";
import { shiftMonths } from "./periods";
import { CHARGE_FOR_WORDING, matchesAny } from "./wording";

export const cadenceSchema = z.enum(["weekly", "fortnightly", "monthly", "quarterly", "yearly"]);
type Cadence = z.infer<typeof cadenceSchema>;

interface CadenceRule {
  cadence: Cadence;
  minDays: number;
  maxDays: number;
  days: number;
  months?: number;
  perMonth: number;
}

const CADENCES: readonly CadenceRule[] = [
  { cadence: "weekly", minDays: 5, maxDays: 9, days: 7, perMonth: 52 / 12 },
  { cadence: "fortnightly", minDays: 12, maxDays: 17, days: 14, perMonth: 26 / 12 },
  { cadence: "monthly", minDays: 26, maxDays: 35, days: 30, months: 1, perMonth: 1 },
  { cadence: "quarterly", minDays: 80, maxDays: 100, days: 91, months: 3, perMonth: 1 / 3 },
  { cadence: "yearly", minDays: 350, maxDays: 380, days: 365, months: 12, perMonth: 1 / 12 },
];

// Fixed defaults for a personal account, documented in the README; not tuned per user.
const MIN_REGULAR_SHARE = 0.6;
const FIXED_AMOUNT_TOLERANCE = 0.02;
const TREND_THRESHOLD = 0.05;
// Purchases are not a schedule unless the amount repeats: the largest at most this times the smallest.
const MAX_PURCHASE_SPREAD = 1.2;
/**
 * Categories where what you pay is whatever you bought that time: a stream mostly in one of these
 * needs a steady amount at any cadence. Bills and subscriptions billed by use vary and still
 * repeat, so, unless weekly or fortnightly, they are judged on their dates alone.
 */
const PURCHASE_CATEGORIES: ReadonlySet<Category> = new Set(["groceries", "eating_out", "shopping"]);
const MAX_PRICE_CHANGES = 3;
/**
 * A yearly cycle at its longest: the history a yearly payment needs to be seen twice, and a
 * stream's last year, the payments its current amount is read from.
 */
export const YEARLY_CYCLE_DAYS = CADENCES.at(-1)!.maxDays;
/** Days after its expected date that a payment not seen yet is late, before it counts as missed. */
export const GRACE_DAYS = 5;

/**
 * What a regular payment not seen past its grace most likely means: money going out to others
 * that stops is most often cancelled (looks_stopped, for information); income, or a move between
 * the owner's own accounts, that stops is worth a look (missed).
 */
export function overdueMeaning(direction: "out" | "in", kind: TransactionKind): "missed" | "looks_stopped" {
  return direction === "out" && kind !== "internal_transfer" ? "looks_stopped" : "missed";
}

/** True once a payment expected on `date` and not seen is past GRACE_DAYS: missed, not just late. */
export function pastGrace(date: string, today: string): boolean {
  return differenceInDays(date, today) > GRACE_DAYS;
}

export const recurringSchema = z.object({
  payee: z.string(),
  payeeKey: z.string().describe("Pass to finance_search_transactions as payeeKey to see every payment"),
  direction: z.enum(["out", "in"]),
  kind: transactionKindSchema.describe("internal_transfer means a regular move to your own account or savings"),
  currency: z.string(),
  cadence: cadenceSchema,
  typicalAmount: nonNegativeDecimalAmountSchema.describe("What it costs now: the median of its last year's payments since its latest price change"),
  lastAmount: nonNegativeDecimalAmountSchema,
  amountPattern: z.enum(["fixed", "variable"]).describe("fixed: every payment the typical amount is read from within 2% of it"),
  trend: z.enum(["rising", "falling", "stable"]).describe("Latest amount against the median of the year before it, 5% threshold; for price steps, see priceChanges"),
  priceChanges: z.array(z.object({
    date: z.string(),
    from: nonNegativeDecimalAmountSchema,
    to: nonNegativeDecimalAmountSchema,
  })).optional().describe("Each payment over 5% away from the one before it, when the two before it were within 2% of each other and the next one didn't go back. Newest first, at most three; usage-billed payments that vary every time have none"),
  monthlyEquivalent: nonNegativeDecimalAmountSchema.describe("Typical amount converted to a monthly rate, rounded to minor units"),
  occurrences: z.number().int(),
  firstDate: z.string(),
  lastDate: z.string(),
  nextExpectedDate: z.string().describe("Estimated from the cadence; banks and merchants can move dates by a few days"),
  status: z.enum(["active", "stopped"]).describe("stopped: no occurrence for more than one and a half cycles"),
  overdue: z.enum(["missed", "looks_stopped"]).optional().describe(`Active, but not seen more than ${GRACE_DAYS} days after nextExpectedDate. looks_stopped: a payment out to others, most often cancelled; missed: income or a move between own accounts, worth a look`),
  accountIds: z.array(accountIdSchema),
  bankCategory: z.string().optional().describe("The bank's transaction type, such as direct debit or card payment"),
});
export type Recurring = z.infer<typeof recurringSchema>;
export type PriceChange = NonNullable<Recurring["priceChanges"]>[number];

interface Occurrence {
  date: string;
  amount: Decimal;
}

/**
 * Finds payments to or from one payee that repeat on a schedule. Same-day payments to one
 * payee are one occurrence. Refunds and cash withdrawals are never recurring, nor is a bank's
 * charge for one of the owner's own transactions (CHARGE_FOR_WORDING), and a payment given back
 * in full (findRefunds) is not an occurrence: it cost nothing.
 */
export function findRecurring(items: readonly AnalyzedTransaction[], today: string): Recurring[] {
  return detectAll(items, today).map(({ recurring }) => recurring);
}

/**
 * Recurring payments out with a price rise: a price change (see steadyAmountChanges) upwards, to
 * at most `maxFactor` times the price before (above that it is an unusual payment, not a price
 * change). The rule finance_list_recurring's priceChanges use, over the history passed in: a
 * caller reading less history can miss a step whose earlier payments fall outside it. Each comes
 * with its rises, newest first, and its own payments, newest first.
 */
export function findPriceRises(items: readonly AnalyzedTransaction[], today: string, maxFactor: number):
  Array<{ recurring: Recurring; rises: PriceChange[]; payments: AnalyzedTransaction[] }> {
  return detectAll(items, today).flatMap(({ recurring, stream, priceChanges }) => {
    const rises = priceChanges.filter(({ from, to }) =>
      new Money(to).greaterThan(from) && new Money(to).lessThanOrEqualTo(new Money(from).times(maxFactor)));
    return recurring.direction === "out" && rises.length > 0 ? [{ recurring, rises, payments: [...stream].reverse() }] : [];
  });
}

interface Detected {
  recurring: Recurring;
  /** The stream's payments, oldest first. */
  stream: readonly AnalyzedTransaction[];
  /** Every price change, newest first: recurring.priceChanges keeps only the newest few. */
  priceChanges: PriceChange[];
}

function chargeForATransaction(item: AnalyzedTransaction): boolean {
  return item.kind === "fee" && matchesAny(CHARGE_FOR_WORDING, item.transaction.description?.trim() ?? "") !== undefined;
}

function detectAll(items: readonly AnalyzedTransaction[], today: string): Detected[] {
  const streams = groupBy(
    items.filter((item) => item.payee.key !== UNKNOWN_PAYEE_KEY && item.kind !== "refund" && item.kind !== "cash_withdrawal" &&
      item.refunded === undefined && !chargeForATransaction(item)),
    (item) => `${item.payee.key}\u0000${item.transaction.currency}\u0000${item.transaction.direction}`,
  );

  const found: Detected[] = [];
  for (const stream of streams.values()) {
    const detected = detect(stream, today);
    if (detected !== undefined) found.push(detected);
  }
  return found.sort(({ recurring: left }, { recurring: right }) =>
    (left.status === right.status ? 0 : left.status === "active" ? -1 : 1) ||
    new Money(right.monthlyEquivalent).comparedTo(left.monthlyEquivalent) ||
    left.payee.localeCompare(right.payee));
}

function detect(stream: readonly AnalyzedTransaction[], today: string): Detected | undefined {
  const byDate = new Map<string, Decimal>();
  for (const item of stream) byDate.set(item.date, (byDate.get(item.date) ?? new Money(0)).plus(item.amount));
  const occurrences: Occurrence[] = [...byDate]
    .map(([date, amount]) => ({ date, amount }))
    .sort((left, right) => left.date.localeCompare(right.date));
  if (occurrences.length < 2) return undefined;

  const intervals = occurrences.slice(1).map((occurrence, index) => differenceInDays(occurrences[index]!.date, occurrence.date));
  const rule = CADENCES.find(({ minDays, maxDays }) => {
    const middle = median(intervals);
    return middle >= minDays && middle <= maxDays;
  });
  if (rule === undefined) return undefined;
  if (occurrences.length < (rule.cadence === "yearly" ? 2 : 3)) return undefined;
  const regular = intervals.filter((days) => days >= rule.minDays && days <= rule.maxDays).length;
  if (regular / intervals.length < MIN_REGULAR_SHARE) return undefined;

  const first = stream[0]!;
  const currency = first.transaction.currency;
  const last = occurrences.at(-1)!;
  const priceChanges = steadyAmountChanges(occurrences, currency);
  // What it costs now: the payments of its last year, since its latest price change. Older ones
  // describe a price or a level of use that has passed, however much history is read. A change
  // on the latest payment counts at once (a yearly fee would otherwise wait a year); one the next
  // payment goes back from is no change (steadyAmountChanges).
  const recentFrom = addDays(last.date, -YEARLY_CYCLE_DAYS);
  const recent = occurrences.filter(({ date }) => date >= recentFrom);
  const priceSince = priceChanges[0]?.date ?? recentFrom;
  const current = recent.filter(({ date }) => date >= priceSince);

  // Weekly or fortnightly payments, or a stream mostly in a purchase category, need the amount to
  // repeat over its whole last year, not only since the latest price change: a dearer purchase
  // after two equal ones looks like a price change, and checking only from it would leave too
  // few payments to judge.
  const purchases = rule.cadence === "weekly" || rule.cadence === "fortnightly" ||
    PURCHASE_CATEGORIES.has(mostCommon(stream.map(({ category }) => category)) ?? "uncategorised");
  const recentAmounts = recent.map(({ amount }) => amount);
  if (purchases && Money.max(...recentAmounts).greaterThan(Money.min(...recentAmounts).times(MAX_PURCHASE_SPREAD))) return undefined;

  const typical = medianAmount(current.map(({ amount }) => amount));
  const earlier = recent.slice(0, -1).map(({ amount }) => amount);
  const before = earlier.length > 0 ? medianAmount(earlier) : occurrences.at(-2)!.amount;
  const fixed = current.every(({ amount }) => within(amount, typical, FIXED_AMOUNT_TOLERANCE));
  const trend = last.amount.greaterThan(before.times(1 + TREND_THRESHOLD))
    ? "rising"
    : last.amount.lessThan(before.times(1 - TREND_THRESHOLD)) ? "falling" : "stable";
  const nextExpectedDate = rule.months === undefined ? addDays(last.date, rule.days) : shiftMonths(last.date, rule.months);
  const stopped = differenceInDays(last.date, today) > Math.round(rule.days * 1.5) + 3;
  const kind = mostCommon(stream.map(({ kind }) => kind)) as TransactionKind;
  const direction = directionOf(first.transaction);
  const bankCategory = mostCommon(stream.map(({ transaction }) => transaction.bankTransactionDescription));

  const recurring: Recurring = {
    payee: first.payee.name,
    payeeKey: first.payee.key,
    direction,
    kind,
    currency,
    cadence: rule.cadence,
    typicalAmount: formatAmount(typical, currency),
    lastAmount: formatAmount(last.amount, currency),
    amountPattern: fixed ? "fixed" : "variable",
    trend,
    ...(priceChanges.length === 0 ? {} : { priceChanges: priceChanges.slice(0, MAX_PRICE_CHANGES) }),
    monthlyEquivalent: formatAmount(typical.times(rule.perMonth).toDecimalPlaces(2), currency),
    occurrences: occurrences.length,
    firstDate: occurrences[0]!.date,
    lastDate: last.date,
    nextExpectedDate,
    status: stopped ? "stopped" : "active",
    ...(!stopped && pastGrace(nextExpectedDate, today) ? { overdue: overdueMeaning(direction, kind) } : {}),
    accountIds: [...new Set(stream.map(({ transaction }) => transaction.accountId))],
    ...(bankCategory === undefined ? {} : { bankCategory }),
  };
  return { recurring, stream, priceChanges };
}

/**
 * Where a price changed, newest first: an amount more than 5% away from the one before it, when that one had
 * been paid at least twice in a row (within 2%) and the next payment doesn't go back to it. A
 * subscription's price steps are found; a usage bill that differs every time has no steady amount
 * to change from, and a one-off payment between steady ones is no change.
 */
function steadyAmountChanges(occurrences: readonly Occurrence[], currency: string): PriceChange[] {
  const changes: PriceChange[] = [];
  for (let index = 2; index < occurrences.length; index += 1) {
    const twoBefore = occurrences[index - 2]!.amount;
    const before = occurrences[index - 1]!.amount;
    const current = occurrences[index]!;
    const next = occurrences[index + 1]?.amount;
    // A payment the next one goes back from (a month of roaming, a pro-rated charge) is unusual,
    // not a new price.
    const wentBack = next !== undefined && within(next, before, FIXED_AMOUNT_TOLERANCE);
    if (within(twoBefore, before, FIXED_AMOUNT_TOLERANCE) && !within(current.amount, before, TREND_THRESHOLD) && !wentBack) {
      changes.push({ date: current.date, from: formatAmount(before, currency), to: formatAmount(current.amount, currency) });
    }
  }
  return changes.reverse();
}

/** Whether `amount` is within `share` of `reference` (both ways). */
function within(amount: Decimal, reference: Decimal, share: number): boolean {
  return amount.minus(reference).abs().lessThanOrEqualTo(reference.times(share));
}

export const upcomingSchema = z.object({
  date: z.string(),
  payee: z.string(),
  payeeKey: z.string(),
  direction: z.enum(["out", "in"]),
  kind: transactionKindSchema,
  amount: nonNegativeDecimalAmountSchema.describe("Its typical amount"),
  currency: z.string(),
  accountIds: z.array(accountIdSchema),
  late: z.literal(true).optional().describe("Expected before today but not seen yet; may still arrive or may have stopped"),
});

/** Expected occurrences of active recurring payments from a few days ago until a date. */
export function projectUpcoming(recurring: readonly Recurring[], today: string, until: string) {
  const upcoming: Array<z.infer<typeof upcomingSchema>> = [];
  for (const item of recurring) {
    if (item.status !== "active") continue;
    const rule = CADENCES.find(({ cadence }) => cadence === item.cadence)!;
    for (let cycle = 1; cycle <= 60; cycle += 1) {
      const date = rule.months === undefined
        ? addDays(item.lastDate, rule.days * cycle)
        : shiftMonths(item.lastDate, rule.months * cycle);
      if (date > until) break;
      if (pastGrace(date, today)) continue;
      upcoming.push({
        date,
        payee: item.payee,
        payeeKey: item.payeeKey,
        direction: item.direction,
        kind: item.kind,
        amount: item.typicalAmount,
        currency: item.currency,
        accountIds: item.accountIds,
        ...(date < today ? { late: true as const } : {}),
      });
    }
  }
  return upcoming.sort((left, right) => left.date.localeCompare(right.date) || left.payee.localeCompare(right.payee));
}

function median(values: readonly number[]): number {
  const sorted = [...values].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
}

function mostCommon<T>(values: readonly T[]): T | undefined {
  const counts = new Map<T, number>();
  for (const value of values) if (value !== undefined) counts.set(value, (counts.get(value) ?? 0) + 1);
  let best: T | undefined;
  let bestCount = 0;
  for (const [value, count] of counts) {
    if (count > bestCount) {
      best = value;
      bestCount = count;
    }
  }
  return best;
}
