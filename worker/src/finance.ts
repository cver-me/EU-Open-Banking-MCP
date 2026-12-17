import { z } from "zod";

// Each provider issues its own ID format; the sync files every account under its provider.
export const accountIdSchema = z
  .string()
  .regex(/^[A-Za-z0-9_-]{1,140}$/)
  .describe("Account ID from finance_list_accounts");

export const countryCodeSchema = z
  .string()
  .length(2)
  .describe("ISO 3166-1 alpha-2 country code");

/** Which accounts a bank login covers, for banks that keep them apart. */
export const psuTypeSchema = z.enum(["personal", "business"]);
export type PsuType = z.infer<typeof psuTypeSchema>;

export const currencySchema = z
  .string()
  .regex(/^[A-Z]{3}$/)
  .describe("ISO 4217 three-letter currency code");

export const exactDecimalAmountSchema = z
  .string()
  .regex(/^-?\d+(?:\.\d+)?$/)
  .describe("Exact decimal string (\"9000.00\" GBP, \"1500\" JPY), never rounded; read it with its currency");

export const nonNegativeDecimalAmountSchema = z
  .string()
  .regex(/^\d+(?:\.\d+)?$/)
  .describe("Exact non-negative decimal string, never rounded; read it with its currency");

/**
 * Without the pattern zod writes beside format "date" in JSON Schema: some 230 characters of
 * leap-year arithmetic in every tool that takes a date, which the format says to a model in one
 * word. Parsing still refuses a day that does not exist.
 */
export const isoDateSchema = z.iso.date().meta({ pattern: undefined });

export const accountUsageSchema = z.enum(["personal", "professional"]);
export const cashAccountTypeSchema = z.enum([
  "current",
  "card",
  "cash",
  "loan",
  "other",
  "savings",
]);
export const balanceTypeSchema = z.enum([
  "closing_available",
  "closing_booked",
  "forward_available",
  "informational",
  "interim_available",
  "interim_booked",
  "opening_available",
  "opening_booked",
  "other",
  "previously_closed_booked",
  "value_date",
  "instant",
]);
export const transactionStatusSchema = z.enum([
  "booked",
  "cancelled",
  "held",
  "other",
  "pending",
  "rejected",
  "scheduled",
]);

/** The statuses that are money that moved: the analysis counts these, and search looks only at them. */
export const countedStatusSchema = transactionStatusSchema.extract(["booked", "pending", "held"]);

export const accountSummarySchema = z.object({
  accountId: accountIdSchema.describe("Opaque account ID accepted by the other finance tools"),
  institution: z.string().describe("The bank or financial institution"),
  country: countryCodeSchema.describe("Country of the bank; does not imply the account's currency"),
  currency: currencySchema.describe("The account's own currency. Not implied by country: a UK bank can hold a EUR account and an EU bank a GBP account. Balances and transactions state their own currency"),
  name: z.string().optional().describe("Account holder name reported by the bank"),
  product: z.string().optional().describe("Bank's product name for the account"),
  description: z.string().optional().describe("Account description supplied by the bank or account owner"),
  nickname: z.string().optional().describe("The owner's own name for the account, set with finance_setup name_account: the account's, not the bank's, so call it institution then nickname (Revolut Pro)"),
  numberEnding: z.string().optional().describe("The last four characters of the account's IBAN or number (a card's last digits), to tell accounts apart; never the whole number. Currency accounts sharing one IBAN share it"),
  usage: accountUsageSchema
    .optional()
    .describe("Whether the account is personal or professional"),
  cashAccountType: cashAccountTypeSchema.describe("Normalized functional type of the account"),
  connectionId: z.string().optional().describe("The bank connection this account comes through, as in finance_get_status connections"),
});

export const balanceSchema = z.object({
  accountId: accountIdSchema,
  nickname: z.string().optional().describe("The owner's own name for the account, as finance_list_accounts gives it; it follows the institution (Revolut Pro)"),
  institution: z.string().describe("Bank or financial institution for this balance"),
  country: countryCodeSchema,
  currency: currencySchema.describe("Currency of this balance amount"),
  amount: exactDecimalAmountSchema,
  balanceType: balanceTypeSchema.describe("Normalized meaning of this balance measurement"),
  label: z.string().optional().describe("Bank-provided balance label; use it to interpret other or ambiguous balance types"),
  referenceDate: isoDateSchema.optional().describe("The bank's date for this balance; some banks give the day it last changed, which can be well before the read"),
  lastChangedAt: z.iso.datetime({ offset: true }).meta({ pattern: undefined }).optional().describe("Bank-reported time this balance last changed; not the time it was fetched"),
});

export const accountReadErrorSchema = z.object({
  accountId: accountIdSchema,
  institution: z.string().describe("Bank or financial institution that could not be read"),
  country: countryCodeSchema,
  code: z.string().min(1).max(100).describe("Stable machine-readable failure code"),
  message: z.string().min(1).max(500).describe("Safe explanation without provider payloads"),
});

export const transactionSchema = z.object({
  accountId: accountIdSchema,
  amount: nonNegativeDecimalAmountSchema.describe(
    "Absolute transaction amount as an exact decimal string; direction determines credit or debit",
  ),
  currency: currencySchema.describe("Currency of this transaction amount; can differ from the account's currency"),
  direction: z
    .enum(["credit", "debit"])
    .describe("credit adds funds to the account; debit removes funds from the account"),
  status: transactionStatusSchema.describe("Normalized lifecycle status of the transaction"),
  transactionDate: isoDateSchema
    .optional()
    .describe(
      "Bank-reported transaction date: purchase date for cards, acquiring date for transfers, receiving date for direct debits",
    ),
  bookingDate: isoDateSchema
    .optional()
    .describe(
      "Accounting date the transaction was recorded on the account books; not the date the user made the payment",
    ),
  valueDate: isoDateSchema
    .optional()
    .describe("Date the funds became available for a credit or ceased to be available for a debit"),
  counterparty: z.string().optional().describe("Other party's name when supplied by the bank"),
  description: z
    .string()
    .optional()
    .describe("Combined remittance information as the bank gives it, with any text the payer added there; the owner's own note is note"),
  merchantCategoryCode: z.string().optional().describe("Merchant category code reported by the bank"),
  providerClassification: z.array(z.string()).optional()
    .describe("Spending classification from the bank data service, broad to narrow, such as [\"Food & Dining\", \"Coffee shops\"]"),
  reference: z.string().optional().describe("Bank-provided immutable entry reference, unique within the account; not a payment reference"),
  paymentReference: z.string().optional().describe("Structured creditor/payment reference supplied by the bank"),
  bankTransactionCode: z.string().optional()
    .describe("The bank's own code for the transaction type, as sent (code, then sub-code after a slash)"),
  providerTransactionCategory: z.string().optional()
    .describe("Transaction type as normalised by the bank data service, the same set across banks, such as purchase, direct debit or transfer"),
  originalAmount: nonNegativeDecimalAmountSchema.optional()
    .describe("Amount in the currency the payment was made in, when that differs from the transaction currency"),
  originalCurrency: currencySchema.optional().describe("Currency the payment was made in, when it differs from the transaction currency"),
  bankTransactionDescription: z.string().optional()
    .describe("Bank-provided description of the transaction type; not an inferred spending category"),
});

export type AccountSummary = z.infer<typeof accountSummarySchema>;
export type AccountReadError = z.infer<typeof accountReadErrorSchema>;
export type AccountUsage = z.infer<typeof accountUsageSchema>;
export type Balance = z.infer<typeof balanceSchema>;
export type BalanceType = z.infer<typeof balanceTypeSchema>;
export type CashAccountType = z.infer<typeof cashAccountTypeSchema>;
export type Transaction = z.infer<typeof transactionSchema>;

/** The longest note the owner can put on a transaction. */
export const NOTE_MAX_LENGTH = 280;
/** A note as the tools return it, beside the transaction it is on. */
export const transactionNoteSchema = z.string()
  .describe("The owner's own note on this transaction, in their words, not the bank's: quote it when it explains the payment. It changes no kind, category or total");
export type TransactionStatus = z.infer<typeof transactionStatusSchema>;

export interface SpendingDateResolution {
  effectiveDate?: string;
  inferred: boolean;
  source: "transaction_date" | "booking_date" | "value_date" | "unknown";
}

/** A transaction's dates (transaction, booking, value) that the bank gave, oldest first. */
export function transactionDates(transaction: Pick<Transaction, "transactionDate" | "bookingDate" | "valueDate">): string[] {
  return [transaction.transactionDate, transaction.bookingDate, transaction.valueDate]
    .filter((date): date is string => date !== undefined)
    .sort();
}

export function resolveSpendingDate(
  transaction: Pick<Transaction, "transactionDate" | "bookingDate" | "valueDate">,
): SpendingDateResolution {
  if (transaction.transactionDate !== undefined) {
    return { effectiveDate: transaction.transactionDate, inferred: false, source: "transaction_date" };
  }

  if (transaction.bookingDate !== undefined &&
      (transaction.valueDate === undefined || transaction.bookingDate <= transaction.valueDate)) {
    return { effectiveDate: transaction.bookingDate, inferred: true, source: "booking_date" };
  }
  if (transaction.valueDate !== undefined) {
    return { effectiveDate: transaction.valueDate, inferred: true, source: "value_date" };
  }
  return { inferred: true, source: "unknown" };
}

export interface TransactionPage {
  transactions: Transaction[];
  continuationKey?: string;
  /** The bank refused to share part of the requested range; no older pages follow. */
  historyUnavailable?: boolean;
}

// Provider keys come from the provider modules; shared schemas don't list them.
export const providerKeySchema = z.string().regex(/^[a-z][a-z0-9_]{0,39}$/);
export type ProviderKey = z.infer<typeof providerKeySchema>;

export const connectionStateSchema = z.enum(["active", "expiring_soon", "expired", "needs_reconnect", "unavailable"]);
export type ConnectionState = z.infer<typeof connectionStateSchema>;

/** One bank connection (consent) and whether it still gives access. */
export const connectionStatusSchema = z.object({
  provider: providerKeySchema.describe("Data provider that holds this connection"),
  institution: z.string().optional().describe("Bank the connection is with"),
  country: countryCodeSchema.optional(),
  state: connectionStateSchema.describe("expiring_soon: consent ends within 14 days; expired and needs_reconnect: no data until the owner reconnects; unavailable: its state could not be read just now"),
  consentExpiresAt: z.string().optional().describe("When the bank consent ends"),
  accountCount: z.number().int().optional(),
});
export type ConnectionStatus = z.infer<typeof connectionStatusSchema>;

/** A live bank connection as setup acts on it: its state plus the ID to reconnect or remove it by. */
export const setupConnectionSchema = connectionStatusSchema.extend({
  connectionId: z.string().describe("This connection's ID; pass it to finance_setup to renew or remove it"),
  psuType: psuTypeSchema.optional(),
  connectedAt: z.string().optional().describe("When the connection was made, where known"),
  accounts: z.array(accountSummarySchema.pick({ accountId: true, currency: true, cashAccountType: true, product: true, description: true, nickname: true }))
    .optional()
    .describe("The accounts this connection gave at the last sync. Empty for a connection not synced yet, or one whose accounts all come through a newer connection to the same bank; absent when the stored history cannot be read"),
});
export type SetupConnection = z.infer<typeof setupConnectionSchema>;
