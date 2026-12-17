// Shared by every operation (src/operations/): date ranges, coverage and the analysed read.
import { z } from "zod";
import type { AnalyzedTransaction } from "../analysis/classify";
import { inRange, type DateRange } from "../analysis/periods";
import { accountReadErrorSchema, isoDateSchema, resolveSpendingDate, type Transaction } from "../finance";
import { differenceInDays, todayIsoDate } from "../lib/dates";
import type { AnalyzedHistory, FinanceData, StoredHistory } from "../store/stored-reads";

// Ranges and lookbacks reach all the history the store holds: ten years is past it, so none hides
// some, while a mistyped year (2205, 1925) is refused rather than read as an empty century. What
// keeps an MCP answer within a model's context is its size, not its range: pages, result limits,
// and test/answer-sizes.test.ts, which measures each tool's largest answer over its whole
// made-up history.
export const MAX_LOOKBACK_MONTHS = 120;
export const MAX_DATE_RANGE_DAYS = 3_653;


export const dataAsOfSchema = z.string()
  .describe("When the data in this answer was synced from the banks (ISO 8601); payments since then do not show yet");

const incompleteReasonSchema = z.enum(["history_unavailable", "not_synced", "missing_dates", "unknown_status"]);

/** How far an answer can be trusted: the analysis tools and search return these fields. */
export const coverageSchema = {
  complete: z.boolean().describe("True when every account's whole range is stored and nothing was skipped; otherwise totals are a lower bound"),
  incompleteReasons: z.array(incompleteReasonSchema),
  dataAsOf: dataAsOfSchema.optional(),
  accountErrors: z.array(accountReadErrorSchema).optional().describe("Accounts not synced yet; their transactions are missing"),
  // Plain fields: the account schema's descriptions would repeat in every analysis tool's schema.
  lateAccounts: z.array(z.object({
    accountId: z.string(),
    institution: z.string().optional(),
    nickname: z.string().optional(),
    currency: z.string().optional(),
    storedFrom: isoDateSchema,
  })).optional().describe("With history_unavailable: accounts whose days before storedFrom are unknown, not zero (their bank did not share them). Other accounts, and currencies none of them hold, are whole"),
};

const coverageObject = z.object(coverageSchema);
export type Coverage = z.infer<typeof coverageObject>;

/** The coverage of `history` from `dateFrom`, counting any records the analysis had to leave out. */
export function coverageOf(
  history: StoredHistory,
  dateFrom: string,
  skipped: { missingDate: number; unknownStatus: number } = { missingDate: 0, unknownStatus: 0 },
): Coverage {
  const incompleteReasons: Coverage["incompleteReasons"] = [];
  // Each account its own: one bank sharing only recent months leaves every other account whole.
  const lateAccounts = [...history.storedFrom].filter(([, storedFrom]) => storedFrom > dateFrom).flatMap(([accountId, storedFrom]) => {
    // An account missing from the list still leaves its days unknown: kept, without its details.
    const account = history.accounts.find((candidate) => candidate.accountId === accountId);
    return [{
      accountId,
      ...(account === undefined ? {} : { institution: account.institution, currency: account.currency }),
      ...(account?.nickname === undefined ? {} : { nickname: account.nickname }),
      storedFrom,
    }];
  }).sort((left, right) => left.storedFrom.localeCompare(right.storedFrom) || left.accountId.localeCompare(right.accountId));
  if (lateAccounts.length > 0) incompleteReasons.push("history_unavailable");
  if (history.unsynced.length > 0) incompleteReasons.push("not_synced");
  if (skipped.missingDate > 0) incompleteReasons.push("missing_dates");
  if (skipped.unknownStatus > 0) incompleteReasons.push("unknown_status");
  return {
    complete: incompleteReasons.length === 0,
    incompleteReasons,
    ...(history.dataAsOf === undefined ? {} : { dataAsOf: history.dataAsOf }),
    ...(history.unsynced.length === 0 ? {} : { accountErrors: history.unsynced }),
    ...(lateAccounts.length === 0 ? {} : { lateAccounts }),
  };
}

/**
 * The range analysed: kinds, refunds, transfers and categories decided over every account's whole
 * stored history, then only the transactions whose analysis date is in the range. The analysis
 * tools, search and the payee category list read through here, so they agree on what is in a
 * range, and a transaction is labelled the same whatever range or account is asked for.
 */
export async function analyze(
  data: FinanceData,
  range: DateRange,
  accountId: string | undefined,
): Promise<{ history: AnalyzedHistory; items: AnalyzedTransaction[]; coverage: Coverage }> {
  const history = await data.analyzed(range, accountId);
  return {
    history,
    items: history.analyzed.filter((item) => inRange(item.date, range)),
    coverage: coverageOf(history, range.dateFrom, history.skipped),
  };
}

/**
 * Newest first by the date that best says when the payment happened: the one the analysis dates
 * it by, so a card payment booked days later sorts on the day it was made, as the app shows it.
 */
export function newestFirst(transactions: readonly Transaction[]): Transaction[] {
  const dateOf = (transaction: Transaction) => resolveSpendingDate(transaction).effectiveDate ?? "";
  return [...transactions].sort((left, right) => dateOf(right).localeCompare(dateOf(left)));
}

/** Days a range covers, both ends included. */
export function rangeDays({ dateFrom, dateTo }: DateRange): number {
  return differenceInDays(dateFrom, dateTo) + 1;
}

export const dateRangeSchema = z
  .object({
    dateFrom: isoDateSchema.describe("Inclusive start date in YYYY-MM-DD format"),
    dateTo: isoDateSchema.describe("Inclusive end date in YYYY-MM-DD format"),
  })
  .superRefine(checkDateRange);

/** What every date range must be: starting no later than today, in order, and not too long. */
export function checkDateRange({ dateFrom, dateTo }: DateRange, context: z.RefinementCtx): void {
  const days = rangeDays({ dateFrom, dateTo });
  const today = todayIsoDate();
  if (dateFrom > today) {
    context.addIssue({
      code: "custom",
      path: ["dateFrom"],
      // Models often do not know today's date; say it so the next call can be right.
      message: `dateFrom must not be in the future; today is ${today} (UTC)`,
    });
  }
  if (days < 1) context.addIssue({ code: "custom", message: "dateTo must not precede dateFrom" });
  if (days > MAX_DATE_RANGE_DAYS) {
    context.addIssue({ code: "custom", message: `Date range cannot exceed ${MAX_DATE_RANGE_DAYS} days` });
  }
}
