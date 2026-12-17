// What the spending chart page and the Worker agree on: the tools it calls, what they answer and
// what it asks. No DOM and only type imports of the Worker, so both builds check it: the page's
// (src/mcp/apps/tsconfig.json) and the Worker's tests (test/app-contract.test.ts), which hold
// these types to the tools' own schemas.
import type { z } from "zod";
import type { BreakdownGroupBy, breakdownDirectionSchema, currencyBreakdownSchema } from "../../analysis/breakdown";
import type { Category } from "../../analysis/categories";
import type { TransactionKind } from "../../analysis/classify";
import type { CompareTo } from "../../analysis/periods";
import type { transactionSchema } from "../../finance";

export const SPENDING_TOOL = "finance_show_spending";
export const SEARCH_TOOL = "finance_search_transactions";

export type Direction = z.infer<typeof breakdownDirectionSchema>;
export type GroupBy = Extract<BreakdownGroupBy, "category" | "payee">;

/** What the chart shows: finance_show_spending's arguments, defaults filled in, as its answer says. */
export interface Args {
  dateFrom: string;
  dateTo: string;
  accountId?: string | undefined;
  groupBy: GroupBy;
  direction: Direction;
  compareTo: CompareTo;
}

export type CurrencyBreakdown = z.infer<typeof currencyBreakdownSchema>;
export type Group = CurrencyBreakdown["groups"][number];
/** finance_show_spending's answer, as far as the page reads it. */
export interface Breakdown {
  byCurrency: Record<string, CurrencyBreakdown>;
  complete: boolean;
  dataAsOf?: string | undefined;
  shown: Args;
}

export type Transaction = Pick<z.infer<typeof transactionSchema>, "amount" | "currency" | "transactionDate" | "bookingDate" | "valueDate" | "description">
  & { payee: string; kind?: TransactionKind | undefined };
/** finance_search_transactions' answer, as far as the page reads it. */
export interface Search {
  transactions: Transaction[];
  nextCursor?: string | undefined;
}

/** What the page asks finance_search_transactions (a type, not an interface: tool arguments are a record). */
export type SearchArgs = {
  dateFrom: string;
  dateTo: string;
  accountId?: string;
  payeeKey?: string;
  category?: Category;
  categoryList?: Direction;
  limit: number;
};

/** The finance_search_transactions arguments for a group's transactions: the ones it counted. */
export function searchArguments(shown: Args, group: Pick<Group, "key">, limit: number): SearchArgs {
  return {
    dateFrom: shown.dateFrom,
    dateTo: shown.dateTo,
    ...(shown.accountId === undefined ? {} : { accountId: shown.accountId }),
    // A category group's key is its category.
    ...(shown.groupBy === "payee" ? { payeeKey: group.key } : { category: group.key as Category, categoryList: shown.direction }),
    limit,
  };
}
