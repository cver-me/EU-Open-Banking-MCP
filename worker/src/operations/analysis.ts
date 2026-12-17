import type Decimal from "decimal.js";
import { z } from "zod";
import { breakDown, breakdownDirectionSchema, breakdownGroupSchema, MAX_BREAKDOWN_TRANSACTIONS, MAX_TRANSACTIONS_PER_GROUP, breakdownGroupBySchema, currencyBreakdownSchema } from "../analysis/breakdown";
import { cashFlowComparisonSchema, flowTotalsSchema, summarizeCashFlow } from "../analysis/cash-flow";
import { comparisonRange, compareToSchema, lookbackRange, shiftMonths, type DateRange } from "../analysis/periods";
import { findRecurring, projectUpcoming, recurringSchema, upcomingSchema, YEARLY_CYCLE_DAYS } from "../analysis/recurring";
import { findingSchema, findingTypeSchema, reviewActivity } from "../analysis/review";
import { groupUnder, modelTransaction, modelTransactionSchema } from "./model-answers";
import { PublicError } from "../errors";
import { accountIdSchema, isoDateSchema, nonNegativeDecimalAmountSchema } from "../finance";
import { addDays, differenceInDays, todayIsoDate } from "../lib/dates";
import { formatAmount, Money } from "../lib/money";
import { analyze, checkDateRange, coverageOf, coverageSchema, dateRangeSchema, MAX_LOOKBACK_MONTHS, rangeDays } from "./common";
import { operation } from "./operation";
import { WHOLE_HISTORY } from "../store/stored-reads";

const MAX_RECURRING_RESULTS = 50;
// Stopped payments last paid this recently are listed without includeStopped: a cancellation,
// or a price change just before one, is what people ask about. Counted from the last payment, so
// a monthly one shows for about six weeks after it is marked stopped, and a stopped quarterly or
// yearly one needs includeStopped.
const RECENTLY_STOPPED_DAYS = 92;
const UPCOMING_MAX_DAYS = 92;
/** Weekly cash flow over a year is 53 rows; over the whole history it would keep growing. */
const MAX_WEEKLY_DAYS = 366;

// The detection itself (holder's name, bank wording, both sides of a move, the payee's category)
// is in the server instructions; each analysis tool says only what the labels mean.
const KIND_NOTE =
  "Each transaction's kind is spending, income, refund, fee, cash_withdrawal or internal_transfer (between the owner's own accounts, savings and currencies: never income or spending).";

/** The range covering both the requested period and its comparison. */
function readRange(range: DateRange, comparison: DateRange | undefined): DateRange {
  return comparison === undefined ? range : { dateFrom: comparison.dateFrom, dateTo: range.dateTo };
}

export const getCashFlow = operation({
  name: "finance_get_cash_flow",
  title: "Get cash flow",
  description:
    `Money in, money out and net per currency for a date range, of all accounts or one, by month or week, optionally against the previous period or the same period last year: "am I spending more than I earn?", "how did this month compare?". Includes pending card payments; never converts currencies; dates by transaction date where the bank gives one. ${KIND_NOTE}`,
  input: dateRangeSchema.extend({
    accountId: accountIdSchema.optional().describe("One account; omit for all accounts, which also finds transfers between them"),
    groupBy: z.enum(["month", "week", "none"]).default("month").describe("Split the range into calendar months or Monday-to-Sunday weeks"),
    compareTo: compareToSchema,
  }).superRefine((input, context) => {
    // The one answer that grows with its range: a row a week would outgrow a model's context.
    if (input.groupBy === "week" && rangeDays(input) > MAX_WEEKLY_DAYS) {
      context.addIssue({ code: "custom", path: ["groupBy"], message: `Weeks cover at most ${MAX_WEEKLY_DAYS} days; group a longer range by month` });
    }
  }),
  output: z.object({
    totalsByCurrency: z.record(z.string(), flowTotalsSchema).describe("Per currency: for one figure, convert them at a rate you know or look up"),
    periods: z.array(z.object({
      period: z.string().describe("YYYY-MM for months, the Monday's date for weeks"),
      dateFrom: z.string(),
      dateTo: z.string(),
      totalsByCurrency: z.record(z.string(), flowTotalsSchema),
    })).optional().describe("Partial first and last periods are clipped to the range"),
    comparison: cashFlowComparisonSchema.optional(),
    ...coverageSchema,
  }),
  async run({ data }, { dateFrom, dateTo, accountId, groupBy, compareTo }) {
    const range = { dateFrom, dateTo };
    const comparison = comparisonRange(range, compareTo);
    const { items, coverage } = await analyze(data, readRange(range, comparison), accountId);
    return { ...summarizeCashFlow(items, range, groupBy, comparison), ...coverage };
  },
});

const BY_CURRENCY = "One breakdown per currency: for one figure, convert them at a rate you know or look up";

/** A breakdown as a model reads it: its groups' transactions without what the group says (./model-answers.ts). */
const modelCurrencyBreakdownSchema = currencyBreakdownSchema.extend({
  groups: z.array(breakdownGroupSchema.extend({ transactions: z.array(modelTransactionSchema).optional() }))
    .describe(currencyBreakdownSchema.shape.groups.description!),
});

const breakdownOutputSchema = z.object({
  byCurrency: z.record(z.string(), currencyBreakdownSchema).describe(BY_CURRENCY),
  ...coverageSchema,
});

export const getSpendingBreakdown = operation({
  name: "finance_get_spending_breakdown",
  title: "Get spending breakdown",
  description:
    `Where money went (or came from) in a date range, grouped by payee, category (spending or income), account, kind or the bank's transaction type, largest first, per currency, with each group's share and optionally its change against the previous period or the same period last year: "where did my money go?", "is that more than usual?". One merchant is one payee group (card numbers, dates and codes removed); each payee can have a spending and an income category (finance_list_payee_categories). Refunds are shown per group, not subtracted. For what a trip cost, set aside what is paid wherever the owner is, such as bills and subscriptions, and say so. A group's key, passed to finance_search_transactions as payeeKey or category (with the direction as categoryList), lists its transactions. ${KIND_NOTE}`,
  input: dateRangeSchema.extend({
    accountId: accountIdSchema.optional().describe("One account; omit for all accounts, which also finds transfers between them"),
    groupBy: breakdownGroupBySchema,
    direction: breakdownDirectionSchema,
    compareTo: compareToSchema,
    limit: z.number().int().min(1).max(50).default(15).describe("Groups to list per currency; the rest are combined in otherGroups"),
    includeTransactions: z.boolean().default(false).describe(`Add each listed group's latest transactions: up to ${MAX_TRANSACTIONS_PER_GROUP} per group and ${MAX_BREAKDOWN_TRANSACTIONS} in all, the largest groups first; a group without them lists in full with finance_search_transactions and its key`),
  }),
  output: breakdownOutputSchema,
  mcpOutput: {
    schema: breakdownOutputSchema.extend({ byCurrency: z.record(z.string(), modelCurrencyBreakdownSchema).describe(BY_CURRENCY) }),
    shape: (output, { groupBy }) => ({
      ...output,
      byCurrency: Object.fromEntries(Object.entries(output.byCurrency).map(([currency, breakdown]) => [currency, {
        ...breakdown,
        groups: breakdown.groups.map((group) => group.transactions === undefined ? group : {
          ...group,
          transactions: group.transactions.map((transaction) => modelTransaction(transaction, groupUnder(groupBy, currency, group.key))),
        }),
      }])),
    }),
  },
  async run({ data }, { dateFrom, dateTo, accountId, groupBy, direction, compareTo, limit, includeTransactions }) {
    const range = { dateFrom, dateTo };
    const comparison = comparisonRange(range, compareTo);
    const { history, items, coverage } = await analyze(data, readRange(range, comparison), accountId);
    return {
      byCurrency: breakDown(items, history.accounts, { range, comparison, groupBy, direction, limit, includeTransactions }),
      ...coverage,
    };
  },
});

/** Groups a chart shows; the rest are combined in otherGroups ("N more"). */
const CHART_GROUPS = 12;

// The dates have defaults so a host can open the chart with no arguments, from its own UI (the
// tool's entrypoints, src/mcp/apps.ts): this month so far, in UTC as the Worker counts today.
export const showSpendingInput = z.object({
  dateFrom: isoDateSchema.default(() => `${todayIsoDate().slice(0, 8)}01`).describe("Inclusive start date in YYYY-MM-DD format; default the 1st of this month"),
  dateTo: isoDateSchema.default(() => todayIsoDate()).describe("Inclusive end date in YYYY-MM-DD format; default today"),
  accountId: accountIdSchema.optional().describe("One account; omit for all accounts"),
  groupBy: breakdownGroupBySchema.unwrap().extract(["category", "payee"]).default("category"),
  direction: breakdownDirectionSchema.unwrap().default("out").describe("out: spending; in: income"),
  compareTo: compareToSchema.unwrap().default("previous_period"),
}).superRefine(checkDateRange);

// MCP only: the page it shows is src/mcp/apps/spending.ts. The model reads the same answer as
// finance_get_spending_breakdown, and what the chart shows, so a client that shows no page still
// gets one and the page needs no copy of the defaults.
export const showSpending = operation({
  name: "finance_show_spending",
  title: "Show spending chart",
  description:
    `Show the owner an interactive chart of their spending or income in a date range, by category or payee, against the period before by default (or the same dates a year earlier): when they ask to see or chart it. The chart is shown to them as it is: don't draw it again or list it as a table; add only what it doesn't show. To work something out, use finance_get_spending_breakdown. In the chart they can switch spending and income, change the period, grouping and currency, and open a group's transactions.`,
  input: showSpendingInput,
  output: getSpendingBreakdown.output.extend({
    shown: showSpendingInput.describe("What the chart shows: the arguments, defaults filled in"),
  }),
  async run(context, input) {
    return { ...await getSpendingBreakdown.run(context, { ...input, limit: CHART_GROUPS, includeTransactions: false }), shown: input };
  },
});

export const listRecurring = operation({
  name: "finance_list_recurring",
  title: "List recurring payments",
  description:
    `Payments and income that repeat on a schedule (weekly to yearly): subscriptions, bills, rent, salary, transfers to savings. Each has its cadence, typical and latest amount, price changes, next expected date and whether it is still active; stopped ones last paid in the last three months are listed too, marked stopped. upcomingUntil lists what is due before a date ("what's left before payday?", with finance_get_balances). Detection needs three payments (two for yearly), so new subscriptions may be missing. For what changed in a period (price rises, payments that stopped or did not arrive), use finance_review_activity. ${KIND_NOTE}`,
  input: z.object({
    accountId: accountIdSchema.optional().describe("One account; omit for all accounts"),
    lookbackMonths: z.number().int().min(3).max(MAX_LOOKBACK_MONTHS).optional().describe("Only the last N months; omit for all stored history"),
    upcomingUntil: isoDateSchema.optional().describe(`List expected occurrences from today until this date (at most ${UPCOMING_MAX_DAYS} days ahead)`),
    includeStopped: z.boolean().default(false).describe("Also list stopped payments last paid over three months ago"),
  }),
  output: z.object({
    recurring: z.array(recurringSchema).describe("Active first, then stopped, each by monthly cost"),
    monthlyByCurrency: z.record(z.string(), z.object({
      out: nonNegativeDecimalAmountSchema.describe("Monthly equivalent of active recurring payments to others"),
      in: nonNegativeDecimalAmountSchema.describe("Monthly equivalent of active recurring income from others"),
    })).describe("Excludes regular transfers between your own accounts"),
    upcoming: z.array(upcomingSchema).optional(),
    ...coverageSchema,
  }),
  async run({ data }, { accountId, lookbackMonths, upcomingUntil, includeStopped }) {
    const today = todayIsoDate();
    if (upcomingUntil !== undefined && (upcomingUntil < today || differenceInDays(today, upcomingUntil) > UPCOMING_MAX_DAYS)) {
      throw new PublicError(
        `upcomingUntil must be between today (${today}, UTC) and ${addDays(today, UPCOMING_MAX_DAYS)}.`,
        "invalid_date_range",
      );
    }
    // All the history by default: a yearly payment is found only once paid twice, and what each
    // costs is read from its own recent payments (recurring.ts), so more history never makes an
    // amount stale. Coverage needs a yearly cycle by default, or the months asked. Months asked
    // are read early by as much as a yearly cycle runs over a year (15 days), so a yearly payment
    // renewed this week is seen with the one before it.
    let read: DateRange = WHOLE_HISTORY;
    let needed = addDays(today, -YEARLY_CYCLE_DAYS);
    if (lookbackMonths !== undefined) {
      const overAYear = differenceInDays(needed, shiftMonths(today, -12));
      needed = lookbackRange(today, lookbackMonths).dateFrom;
      read = { dateFrom: addDays(needed, -overAYear), dateTo: today };
    }
    const { history, items } = await analyze(data, read, accountId);
    const coverage = coverageOf(history, needed, history.skipped);
    const recurring = findRecurring(items, today);
    const monthly = new Map<string, { out: Decimal; in: Decimal }>();
    for (const item of recurring) {
      if (item.status !== "active" || item.kind === "internal_transfer") continue;
      const totals = monthly.get(item.currency) ?? { out: new Money(0), in: new Money(0) };
      totals[item.direction] = totals[item.direction].plus(item.monthlyEquivalent);
      monthly.set(item.currency, totals);
    }
    return {
      recurring: recurring.filter((item) => includeStopped || item.status === "active" || differenceInDays(item.lastDate, today) <= RECENTLY_STOPPED_DAYS).slice(0, MAX_RECURRING_RESULTS),
      monthlyByCurrency: Object.fromEntries([...monthly].map(([currency, totals]) => [currency, {
        out: formatAmount(totals.out, currency),
        in: formatAmount(totals.in, currency),
      }])),
      ...(upcomingUntil === undefined ? {} : { upcoming: projectUpcoming(recurring, today, upcomingUntil) }),
      ...coverage,
    };
  },
});

const reviewOutputSchema = z.object({
  findings: z.array(findingSchema).describe("Grouped by type, at most 10 per type"),
  truncatedTypes: z.array(findingTypeSchema).optional().describe("Finding types that had more than 10 results"),
  baseline: z.object({ dateFrom: z.string(), dateTo: z.string() }),
  ...coverageSchema,
});

export const activityReview = operation({
  name: "finance_review_activity",
  title: "Review activity",
  description:
    `Activity in a date range worth a second look, judged against the months before it: possible duplicate charges, fees and interest, recurring payments whose price rose, regular payments or income that did not arrive, payments much larger than usual for their payee or overall, and first payments to new payees: "anything I should look at?". Findings are prompts to check, not conclusions: two equal payments can both be real. Each has its supporting transactions. ${KIND_NOTE}`,
  input: dateRangeSchema.extend({
    accountId: accountIdSchema.optional().describe("One account; omit for all accounts"),
    baselineMonths: z.number().int().min(1).max(6).default(3).describe("Months before dateFrom used to judge what is usual"),
  }),
  output: reviewOutputSchema,
  mcpOutput: {
    // A finding's transactions without its currency and payee, the bank's reference and a booked status (modelTransaction).
    schema: reviewOutputSchema.extend({
      findings: z.array(findingSchema.extend({ transactions: z.array(modelTransactionSchema).describe(findingSchema.shape.transactions.description!) }))
        .describe(reviewOutputSchema.shape.findings.description!),
    }),
    shape: (output) => ({
      ...output,
      findings: output.findings.map((finding) => ({
        ...finding,
        transactions: finding.transactions.map((transaction) => modelTransaction(transaction, { currency: finding.currency, payeeKey: finding.payeeKey })),
      })),
    }),
  },
  async run({ data }, { dateFrom, dateTo, accountId, baselineMonths }) {
    const range = { dateFrom, dateTo };
    const baseline = { dateFrom: shiftMonths(dateFrom, -baselineMonths), dateTo: addDays(dateFrom, -1) };
    const { items, coverage } = await analyze(data, { dateFrom: baseline.dateFrom, dateTo }, accountId);
    const { findings, truncated } = reviewActivity(items, range, todayIsoDate(), baseline.dateFrom);
    return {
      findings,
      ...(truncated.length === 0 ? {} : { truncatedTypes: truncated }),
      baseline,
      ...coverage,
    };
  },
});
