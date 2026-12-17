// The bank records as stored: accounts, balances, and transactions listed or searched in pages.
import { z } from "zod";
import { PublicError } from "../errors";
import {
  accountIdSchema,
  accountReadErrorSchema,
  accountSummarySchema,
  balanceSchema,
  connectionStatusSchema,
  currencySchema,
  exactDecimalAmountSchema,
  isoDateSchema,
  NOTE_MAX_LENGTH,
  resolveSpendingDate,
  transactionNoteSchema,
  transactionSchema,
  transactionStatusSchema,
  type Transaction,
} from "../finance";
import { applied, categoryDirectionSchema, categorySchema, decidedBySchema, incomeCategorySchema, spendingCategorySchema } from "../analysis/categories";
import { transactionKindSchema, type AnalyzedTransaction } from "../analysis/classify";
import { payeeKey, payeeOf, type Payee } from "../analysis/payee";
import { base64UrlDecode, base64UrlEncode, sha256 } from "../lib/crypto";
import { analyze, coverageOf, coverageSchema, dataAsOfSchema, dateRangeSchema, newestFirst } from "./common";
import { TRANSACTION_ID_LENGTH, type AnalyzedHistory, type FinanceData, type StoredHistory } from "../store/stored-reads";
import { operation } from "./operation";

const MAX_TRANSACTIONS_PER_RESULT = 100;
const DEFAULT_TRANSACTIONS_PER_RESULT = 50;

const transactionFiltersSchema = dateRangeSchema.extend({
  status: transactionStatusSchema
    .optional()
    .describe("Optional normalized transaction status filter"),
});

export const listedTransactionSchema = transactionSchema.extend({
  id: z.string().describe("This transaction's id, for finance_set_transaction_note. It changes when the bank replaces the transaction (a pending payment booked, a corrected entry), so look it up again rather than keep it"),
  payee: z.string().describe("The payee it counts under: the counterparty or a name read from the description, without card numbers or reference codes, after same-payee decisions (see bankPayee); a refund that names no shop shows the shop it gives back a payment to"),
  payeeKey: z.string().describe("Grouping key for the payee; pass to finance_search_transactions as payeeKey"),
  payeeCategory: z.object({
    category: spendingCategorySchema,
    source: decidedBySchema.describe("Who decided it: the Workers AI decision model or the owner"),
  }).optional().describe("The payee's spending category, when one is decided; set it with finance_set_payee_category"),
  payeeIncomeCategory: z.object({
    category: incomeCategorySchema,
    source: decidedBySchema.describe("Who decided it: the Workers AI decision model or the owner"),
  }).optional().describe("The income category of the money the payee sends, when one is decided; set it with finance_set_payee_category and direction in"),
  bankPayee: z.object({
    payeeKey: z.string(),
    payee: z.string(),
  }).optional().describe("The payee as the bank named it, when that name counts as another payee (alsoKnownAs); keep it apart with finance_set_same_payee and this payeeKey"),
  kind: transactionKindSchema.optional()
    .describe("What the analysis counts it as, as the analysis tools do; internal_transfer is a move between the owner's own accounts. Absent for a record no total counts: cancelled, scheduled, zero or undated"),
  category: categorySchema.optional()
    .describe("The category the analysis tools count it under: a spending category for spending and refunds, an income category for income (money_back for money back from a payee with no spending category that applies), or fees, cash, transfers or uncategorised. Absent when kind is"),
  categoryList: categoryDirectionSchema.optional()
    .describe("Which of the payee's categories decides category: out the spending one, in the income one. To change it, pass this as direction to finance_set_payee_category. Absent when kind is"),
  otherSide: z.object({
    accountId: accountIdSchema,
    date: isoDateSchema.describe("The date the analysis places it on"),
    amount: exactDecimalAmountSchema,
    currency: currencySchema,
  }).optional().describe("For a move between the owner's own accounts, its other side when found: the account it went to or came from, and what left or arrived there, which differs for a currency exchange or a fee. A transfer without it is one-sided: its other account is not connected or its other side was not found, so do not look for it"),
  note: transactionNoteSchema.optional(),
});
type ListedTransaction = z.infer<typeof listedTransactionSchema>;

/**
 * A transaction as finance_list_transactions and finance_search_transactions page it: a listed
 * row without what repeats another of its fields or tells a model nothing (the bank's entry
 * reference, which search still matches). Pages are what a model reads most, and every field
 * left out is left out of every row; the snapshot, for the app, keeps whole rows.
 */
export const pageTransactionSchema = listedTransactionSchema.omit({ reference: true }).extend({
  status: transactionStatusSchema.optional().describe("Normalized lifecycle status; absent when booked"),
  bookingDate: listedTransactionSchema.shape.bookingDate.describe("Accounting date the transaction was recorded on the account books; absent when the bank gave none or it is transactionDate"),
  valueDate: absentWhen(listedTransactionSchema.shape.valueDate, "the bank gave none or it is the booking date (or, with none, transactionDate)"),
  counterparty: absentWhen(listedTransactionSchema.shape.counterparty, "the bank gave none or it is payee"),
  description: absentWhen(listedTransactionSchema.shape.description, "the bank gave none or it repeats counterparty or payee"),
  payeeCategory: listedTransactionSchema.shape.payeeCategory.describe("The payee's spending category, when one is decided and it is not the model's choice of category; set it with finance_set_payee_category"),
  payeeIncomeCategory: listedTransactionSchema.shape.payeeIncomeCategory.describe("The income category of the money the payee sends, when one is decided and it is not the model's choice of category; set it with finance_set_payee_category and direction in"),
  categoryList: listedTransactionSchema.shape.categoryList.describe("Which of the payee's categories decides category: out the spending one, in the income one; absent when it follows direction (out for a debit, in for a credit) or kind is"),
});
type PageTransaction = z.infer<typeof pageTransactionSchema>;

/** A listed row as a page shows it (pageTransactionSchema). */
export function pageRow({ reference: _reference, ...row }: ListedTransaction): PageTransaction {
  const page: PageTransaction = { ...row };
  if (row.status === "booked") delete page.status;
  if (row.bookingDate !== undefined && row.bookingDate === row.transactionDate) delete page.bookingDate;
  if (row.valueDate !== undefined && row.valueDate === (row.bookingDate ?? row.transactionDate)) delete page.valueDate;
  if (row.counterparty === row.payee) delete page.counterparty;
  if (row.description !== undefined && (row.description === row.counterparty || row.description === row.payee)) delete page.description;
  // The owner's choice stays shown, so a model knows not to change it unasked.
  if (row.payeeCategory?.source === "model" && row.categoryList === "out" && row.payeeCategory.category === row.category) delete page.payeeCategory;
  if (row.payeeIncomeCategory?.source === "model" && row.categoryList === "in" && row.payeeIncomeCategory.category === row.category) delete page.payeeIncomeCategory;
  if (row.categoryList === (row.direction === "debit" ? "out" : "in")) delete page.categoryList;
  return page;
}

/** A field as finance.ts describes it, saying when a page leaves it out. */
function absentWhen<T extends z.ZodType>(field: T, when: string): T {
  return field.describe(`${field.description}; absent when ${when}`);
}

function listed(
  transaction: Transaction,
  payee: Payee,
  bank: Payee,
  history: Pick<StoredHistory, "categories" | "samePayees" | "ids" | "annotations">,
  item?: AnalyzedTransaction,
): ListedTransaction {
  const id = history.ids.get(transaction);
  if (id === undefined) throw new Error("A stored transaction has no row key");
  const note = history.annotations.get(transaction)?.note;
  const payeeCategory = applied(history.categories.out.get(payee.key));
  const payeeIncomeCategory = applied(history.categories.in.get(payee.key));
  // Only a name merged by a same-payee decision: a refund counted under the shop it gives back a
  // payment of (findRefunds) is not one, and keeping it apart would change nothing.
  const merged = bank.key !== payee.key && history.samePayees.headOf(bank.key) === payee.key;
  return {
    id, ...transaction, payee: payee.name, payeeKey: payee.key,
    ...(payeeCategory === undefined ? {} : { payeeCategory }),
    ...(payeeIncomeCategory === undefined ? {} : { payeeIncomeCategory }),
    ...(merged ? { bankPayee: { payeeKey: bank.key, payee: bank.name } } : {}),
    ...(item === undefined ? {} : { kind: item.kind, category: item.category, categoryList: item.categoryList }),
    ...(item?.transferWith === undefined ? {} : { otherSide: otherSideOf(item.transferWith) }),
    ...(note === undefined ? {} : { note }),
  };
}

function otherSideOf({ transaction, date }: AnalyzedTransaction): NonNullable<ListedTransaction["otherSide"]> {
  return { accountId: transaction.accountId, date, amount: transaction.amount, currency: transaction.currency };
}

/**
 * Each of the history's records as the lists show it, with its analysis when it has one: under
 * the payee the analysis counts it under (a refund that names only the owner, under the shop it
 * gives back a payment of). A record the analysis leaves out (cancelled, scheduled, zero,
 * undated) shows its bank payee after same-payee decisions.
 */
export function listedRows(
  history: AnalyzedHistory,
): (transaction: Transaction) => { row: ListedTransaction; item?: AnalyzedTransaction } {
  const items = new Map(history.analyzed.map((item) => [item.transaction, item]));
  return (transaction) => {
    const item = items.get(transaction);
    if (item !== undefined) return { row: listed(transaction, item.payee, item.bankPayee, history, item), item };
    const bank = payeeOf(transaction);
    return { row: listed(transaction, history.samePayees.resolve(bank), bank, history) };
  };
}

const limitSchema = z
  .number()
  .int()
  .min(1)
  .max(MAX_TRANSACTIONS_PER_RESULT)
  .default(DEFAULT_TRANSACTIONS_PER_RESULT)
  .describe("Maximum number of transactions to return in this page");

const cursorSchema = z
  .string()
  .min(1)
  .max(1_024)
  .optional()
  .describe("Opaque nextCursor from the preceding call with the same filters");

const nextCursorSchema = z
  .string()
  .optional()
  .describe("Opaque cursor to continue the same query; absent on the last page");

// Binds a page to the tool, its filters and the stored data it came from (pager).
const pageCursorSchema = z.object({
  v: z.literal(5),
  key: z.string().max(40),
  version: z.string().max(40).optional(),
  offset: z.number().int().min(1).max(100_000),
});
type PageCursor = z.infer<typeof pageCursorSchema>;

export const listAccounts = operation({
  name: "finance_list_accounts",
  title: "List financial accounts",
  description:
    `The owner's accounts, with opaque IDs and each account's own currency (a bank's country does not imply it), and every bank connection with its state and consent expiry: an expired or needs_reconnect connection's accounts stop updating until the owner renews it with finance_setup (connectionId from finance_get_status). A named account has a nickname: call it institution then nickname (Revolut Pro). numberEnding is the last four characters of its IBAN or number, never the whole.`,
  input: z.strictObject({}),
  output: z.object({
    accounts: z.array(accountSummarySchema),
    connections: z.array(connectionStatusSchema.omit({ provider: true, accountCount: true })),
    dataAsOf: dataAsOfSchema,
  }),
  async run({ data }) {
    const { accounts, connections, dataAsOf } = await data.accounts();
    // Which provider holds a connection is the Worker's business, not the agent's.
    return { accounts, connections: connections.map(({ provider: _provider, accountCount: _count, ...connection }) => connection), dataAsOf };
  },
});

const ACCOUNT_NAME_MAX = 40;

/** API only: MCP clients name an account with finance_setup's name_account, as it is needed once per account. */
export const setAccountName = operation({
  name: "finance_set_account_name",
  title: "Name an account",
  description:
    "Give an account the owner's own name, without the bank's, such as \"Pro\" for one of two Revolut accounts the bank labels alike. Every tool and the app then show it as the account's nickname, after the bank's name (Revolut Pro), and spending by account is labelled so. It follows the account when its bank is reconnected and the accountId changes. Pass name null (or empty) to clear it and show the bank's own label again. numberEnding helps the owner tell which account is which.",
  input: z.object({
    accountId: accountIdSchema.describe("accountId from finance_list_accounts"),
    name: z.string().trim().max(ACCOUNT_NAME_MAX).nullable().describe(`The name, up to ${ACCOUNT_NAME_MAX} characters, or null to clear it`),
  }),
  output: z.object({
    accountId: z.string(),
    name: z.string().nullable(),
  }),
  effect: "writes",
  async run({ data }, { accountId, name }) {
    const saved = name === null || name === "" ? null : name;
    await data.setAccountName(accountId, saved);
    return { accountId, name: saved };
  },
});

export const setTransactionNote = operation({
  name: "finance_set_transaction_note",
  title: "Set a transaction's note",
  description:
    `Save the owner's note on a transaction (id from finance_list_transactions, finance_search_transactions or finance_list_notes), in their words: never one of your own. When the bank books or corrects the transaction, the note follows it if one transaction clearly is it, else finance_list_notes shows it as unattached. It changes no total.`,
  input: z.object({
    id: z.string().length(TRANSACTION_ID_LENGTH),
    note: z.string().trim().max(NOTE_MAX_LENGTH).nullable().describe("null clears it"),
  }),
  output: z.object({
    id: z.string(),
    note: z.string().nullable(),
  }),
  effect: "writes",
  async run({ data }, { id, note }) {
    return { id, note: await data.setTransactionNote(id, cleanNote(note)) };
  },
});

/**
 * One line of plain text: line breaks, control characters, text-direction overrides and runs of
 * spaces become one space (emoji joiners stay). Empty clears it.
 */
function cleanNote(note: string | null): string | null {
  if (note === null) return null;
  const cleaned = note.replace(/[\p{Cc}\p{Zl}\p{Zp}\u202A-\u202E\u2066-\u2069\s]+/gu, " ").trim();
  return cleaned === "" ? null : cleaned;
}

const listedNoteSchema = z.object({
  id: z.string().describe("The transaction's id, for finance_set_transaction_note"),
  note: transactionNoteSchema,
  setAt: z.string().describe("When the owner last set it (ISO 8601)"),
  unattached: z.literal(true).optional()
    .describe("The bank no longer returns this transaction and no single transaction is clearly it (the sync keeps looking): transaction is the copy kept when the note was last set or moved. Tell the owner; they can set the note again on the right transaction and clear this one"),
  transaction: z.object({
    accountId: accountIdSchema,
    date: isoDateSchema.optional(),
    amount: exactDecimalAmountSchema,
    currency: currencySchema,
    direction: z.enum(["credit", "debit"]),
    status: transactionStatusSchema,
    payee: z.string(),
    description: z.string().optional(),
  }),
});

export const listNotes = operation({
  name: "finance_list_notes",
  title: "List the owner's notes",
  description:
    `The owner's notes, newest first, each with its transaction; unattached: the bank no longer returns it.`,
  input: z.strictObject({}),
  output: z.object({
    notes: z.array(listedNoteSchema),
    dataAsOf: dataAsOfSchema,
  }),
  async run({ data }) {
    const { notes, dataAsOf } = await data.notes();
    return {
      notes: notes.map(({ id, note, decidedAt, transaction, attached }) => {
        const date = resolveSpendingDate(transaction).effectiveDate;
        return {
          id, note, setAt: new Date(decidedAt).toISOString(),
          ...(attached ? {} : { unattached: true as const }),
          transaction: {
            accountId: transaction.accountId,
            ...(date === undefined ? {} : { date }),
            amount: transaction.amount,
            currency: transaction.currency,
            direction: transaction.direction,
            status: transaction.status,
            payee: payeeOf(transaction).name,
            ...(transaction.description === undefined ? {} : { description: transaction.description }),
          },
        };
      }),
      dataAsOf,
    };
  },
});

export const getBalances = operation({
  name: "finance_get_balances",
  title: "Get account balances",
  description:
    `Bank-reported balances of one account or all, as of the last sync. Several balances of one account are alternative measurements of the same money, not parts of it; balanceType and label say which. referenceDate and lastChangedAt are the bank's own dates: an older one means nothing has moved, not stale data (finance_get_status staleAccounts says which accounts are behind). Accounts not synced yet are in errors.`,
  input: z.object({ accountId: accountIdSchema.optional() }),
  output: z.object({
    balances: z.array(balanceSchema).describe("Each in its account's currency: for one figure, convert them at a rate you know or look up"),
    errors: z.array(accountReadErrorSchema),
    dataAsOf: dataAsOfSchema.optional(),
  }),
  run: ({ data }, { accountId }) => data.balances(accountId),
});

export const listTransactions = operation({
  name: "finance_list_transactions",
  title: "List transactions",
  description:
    `A page of transactions, newest first, of one account or all, optionally by status (also cancelled, rejected or scheduled ones), each with the payee it counts under in the analysis tools and that payee's category; a row without status is booked. A transaction is included when any of its dates falls in the range. Totals and groups come ready-made from the analysis tools; to find transactions, use finance_search_transactions.`,
  input: transactionFiltersSchema.extend({
    accountId: accountIdSchema.optional().describe("Account to list; omit to list every account's transactions together"),
    limit: limitSchema,
    cursor: cursorSchema,
  }),
  output: z.object({
    transactions: z.array(pageTransactionSchema),
    nextCursor: nextCursorSchema,
    historyUnavailable: z
      .literal(true)
      .optional()
      .describe("The range starts before the stored history of an account: the bank did not share those days"),
    dataAsOf: dataAsOfSchema.optional(),
    accountErrors: coverageSchema.accountErrors,
  }),
  async run({ data }, args) {
    const { limit, cursor, ...filters } = args;
    const page = await pager(data, "finance_list_transactions", filters, cursor);
    // Read as the analysis tools read, so a record shows the payee they count it under.
    const { history } = await analyze(data, filters, filters.accountId);
    const coverage = coverageOf(history, filters.dateFrom);
    // The history holds the asked account's records in the range only.
    const matching = history.transactions.filter((transaction) =>
      filters.status === undefined || transaction.status === filters.status);
    const rowOf = listedRows(history);
    return {
      ...page(newestFirst(matching), limit, (transaction) => pageRow(rowOf(transaction).row)),
      ...(coverage.incompleteReasons.includes("history_unavailable") ? { historyUnavailable: true as const } : {}),
      ...(coverage.dataAsOf === undefined ? {} : { dataAsOf: coverage.dataAsOf }),
      ...(coverage.accountErrors === undefined ? {} : { accountErrors: coverage.accountErrors }),
    };
  },
});

export const searchTransactions = operation({
  name: "finance_search_transactions",
  title: "Search transactions",
  description:
    `Find transactions by query (text), payeeKey or category, at least one, in one account or all, newest first, in pages. Searches what the analysis tools count (booked, pending, held), dated as they date them, so a finance_get_spending_breakdown group's key, passed as payeeKey or category, lists that group in full with its refunds. Text matches descriptions, counterparties, references, the bank's classification and the owner's notes. A row without status is booked. For cancelled, rejected or scheduled records, use finance_list_transactions with status.`,
  input: dateRangeSchema.extend({
    accountId: accountIdSchema.optional().describe("Account to search; omit to search every account"),
    query: z
      .string()
      .trim()
      .min(2)
      .max(100)
      .optional()
      .describe("Case-insensitive text to match against description, counterparty, entry/payment references, bank classification description, or the owner's note"),
    payeeKey: z
      .string()
      .trim()
      .min(1)
      .max(100)
      .optional()
      .describe("Payee key from another finance tool, such as finance_get_spending_breakdown; a payee name also works"),
    category: categorySchema
      .optional()
      .describe("Category as the analysis tools give it: a spending or income category, or fees, cash, transfers (between the owner's own accounts) or uncategorised"),
    categoryList: categoryDirectionSchema
      .optional()
      .describe("Only transactions of this categoryList: out (spending) or in (income). people, transfers and uncategorised are in both: pass a breakdown's direction with its category"),
    status: z.enum(["booked", "pending", "held"]).optional().describe("Optional lifecycle status filter"),
    limit: limitSchema,
    cursor: cursorSchema,
  }),
  output: z.object({
    transactions: z.array(pageTransactionSchema),
    nextCursor: nextCursorSchema,
    ...coverageSchema,
    complete: coverageSchema.complete
      .describe("True when every account's whole range is stored and no record had to be left out; more matches than limit are signalled by nextCursor, not here"),
    accountErrors: coverageSchema.accountErrors.describe("Accounts not synced yet; they were not searched"),
  }),
  async run({ data }, args) {
    const { limit, cursor, ...filters } = args;
    const { query, payeeKey: payeeFilter, category, categoryList, status } = filters;
    if (query === undefined && payeeFilter === undefined && category === undefined) {
      throw new PublicError("Give a query (text to find), a payeeKey or a category (from an analysis tool), or several.", "invalid_search");
    }
    const page = await pager(data, "finance_search_transactions", filters, cursor);
    // Read as the analysis tools read, so a group they report lists here in full.
    const { history, items, coverage } = await analyze(data, filters, filters.accountId);
    const needle = query?.toLocaleLowerCase();
    // A key from before two payees were decided to be one finds the payee it now counts under.
    const wantedPayee = payeeFilter === undefined ? undefined
      : history.samePayees.headOf(payeeKey(payeeFilter));
    const matches = items.filter((item) => {
      const { transaction, payee, category: itemCategory, categoryList: itemList } = item;
      if (category !== undefined && itemCategory !== category) return false;
      if (categoryList !== undefined && itemList !== categoryList) return false;
      if (status !== undefined && transaction.status !== status) return false;
      if (wantedPayee !== undefined && payee.key !== wantedPayee) return false;
      if (needle === undefined) return true;
      return [transaction.counterparty, transaction.description, transaction.reference,
        transaction.paymentReference, transaction.bankTransactionDescription, item.note]
        .filter((part): part is string => part !== undefined)
        .join(" ")
        .toLocaleLowerCase()
        .includes(needle);
    });
    // The analysis returns its items oldest first by its own date.
    return { ...page(matches.reverse(), limit, (item) => pageRow(listed(item.transaction, item.payee, item.bankPayee, history, item))), ...coverage };
  },
});

/**
 * Pages of one call's results, in the order given. The cursor binds the tool and its filters
 * (as a digest, so it stays short whatever the filters hold) and the stored data it was cut
 * from (its version, which every write changes): a bad cursor fails before anything is read,
 * and one whose data has changed since (a sync ran, a category or same-payee decision changed,
 * or the results shrank) fails instead of skipping or repeating rows.
 */
async function pager(data: FinanceData, tool: string, filters: Record<string, unknown>, cursor: string | undefined) {
  const key = await digest(JSON.stringify({ tool, ...filters }));
  const from = cursor === undefined ? undefined : readCursor(cursor, key);
  // Read before the data: a write in between makes the next page fail, never skip rows.
  const version = await data.version();
  return <T>(items: readonly T[], limit: number, row: (item: T) => PageTransaction) => {
    const offset = from?.offset ?? 0;
    if (from !== undefined && (from.version !== version || offset >= items.length)) {
      throw new PublicError(
        "The stored data changed since the previous page (a sync ran, or a category or same payee changed). Omit cursor to restart pagination.",
        "cursor_stale",
      );
    }
    const next = offset + limit;
    return {
      transactions: items.slice(offset, next).map(row),
      ...(next < items.length ? { nextCursor: encodeCursor({ v: 5, key, ...(version === undefined ? {} : { version }), offset: next }) } : {}),
    };
  };
}

async function digest(text: string): Promise<string> {
  return base64UrlEncode((await sha256(text)).slice(0, 16));
}

function encodeCursor(cursor: PageCursor): string {
  return base64UrlEncode(new TextEncoder().encode(JSON.stringify(cursor)));
}

function readCursor(cursor: string, key: string): PageCursor {
  let parsed: PageCursor;
  try {
    parsed = pageCursorSchema.parse(JSON.parse(new TextDecoder().decode(base64UrlDecode(cursor))));
  } catch {
    throw new PublicError("Invalid transaction cursor. Omit cursor to restart pagination.", "invalid_cursor");
  }
  if (parsed.key !== key) {
    throw new PublicError(
      "The transaction cursor does not match the current filters. Omit cursor to restart pagination.",
      "cursor_filter_mismatch",
    );
  }
  return parsed;
}
