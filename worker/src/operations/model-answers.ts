// What a model reads of the answers that carry analysed transactions and payee names, where the
// app's answer repeats itself: a transaction listed under a currency, a payee group or a finding
// about one payee says that currency or payee again, and each other name of a payee comes with
// its key. Models read these through MCP (Operation.mcpOutput); the app keeps the whole answer.
// Counted on a year-plus real history (2026-12-16), these fields were some two fifths of a year's
// breakdown with transactions, and alsoKnownAs over a third of the payee list.
import { z } from "zod";
import { analyzedTransactionSchema, type BreakdownGroupBy } from "../analysis/breakdown";

type AnalyzedTransactionOutput = z.infer<typeof analyzedTransactionSchema>;

const { shape } = analyzedTransactionSchema;

/** An analysed transaction as a model reads it (modelTransaction). */
export const modelTransactionSchema = analyzedTransactionSchema.omit({ reference: true }).extend({
  currency: shape.currency.optional().describe("Absent when it is the currency it is listed under"),
  status: shape.status.optional().describe("Absent when booked"),
  payee: shape.payee.optional().describe("Normalized payee name; absent when it is the payee of its group or finding"),
  payeeKey: shape.payeeKey.optional().describe("Payee key; pass to finance_search_transactions as payeeKey. Absent when it is the payee of its group or finding"),
  accountId: shape.accountId.optional().describe("Absent when it is the account of its group"),
  kind: shape.kind.optional().describe("Absent when it is the kind of its group"),
  category: shape.category.describe(`${shape.category.description}; absent when it is the category of its group`),
});
export type ModelTransaction = z.infer<typeof modelTransactionSchema>;

/** What a transaction is listed under: what it need not say again. */
export interface ListedUnder {
  currency?: string | undefined;
  payeeKey?: string | undefined;
  category?: string | undefined;
  accountId?: string | undefined;
  kind?: string | undefined;
}

/**
 * The transaction without what it is listed under, the bank's entry reference (search still
 * matches it) and a booked status. The category's source goes with the category.
 */
export function modelTransaction({ reference: _reference, ...transaction }: AnalyzedTransactionOutput, under: ListedUnder): ModelTransaction {
  const lean: ModelTransaction = { ...transaction };
  if (transaction.currency === under.currency) delete lean.currency;
  if (transaction.status === "booked") delete lean.status;
  if (under.payeeKey !== undefined && transaction.payeeKey === under.payeeKey) {
    delete lean.payee;
    delete lean.payeeKey;
  }
  if (under.category !== undefined && transaction.category === under.category) {
    delete lean.category;
    delete lean.categorySource;
  }
  if (transaction.accountId === under.accountId) delete lean.accountId;
  if (transaction.kind === under.kind) delete lean.kind;
  return lean;
}

/** What a breakdown group's key stands for, by how the breakdown is grouped. */
export function groupUnder(groupBy: BreakdownGroupBy, currency: string, key: string): ListedUnder {
  switch (groupBy) {
    case "payee": return { currency, payeeKey: key };
    case "category": return { currency, category: key };
    case "account": return { currency, accountId: key };
    case "kind": return { currency, kind: key };
    case "bank_category": return { currency };
  }
}
