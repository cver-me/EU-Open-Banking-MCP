// The whole analysed history in one answer, for the app's own copy (API only: no model needs it
// whole). Labelled by the same analysis the tools slice (data.analyzed), so the app's totals
// agree with every tool's. The route carries the stored-data ETag: the app downloads it again
// only after a sync, a decision or a deploy.
import { z } from "zod";
import { leftOut } from "../analysis/classify";
import { accountReadErrorSchema, isoDateSchema, resolveSpendingDate } from "../finance";
import { WHOLE_HISTORY } from "../store/stored-reads";
import { dataAsOfSchema, newestFirst } from "./common";
import { operation } from "./operation";
import { listedRows, listedTransactionSchema } from "./records";

const snapshotTransactionSchema = listedTransactionSchema.extend({
  date: isoDateSchema.optional().describe("The date the analysis places it on, and lists sort it by: transaction date, else the earlier of booking and value date. Absent only when it has none"),
  leftOut: z.enum(["missingDate", "unknownStatus", "notMoney"]).optional()
    .describe("Why the analysis leaves it out of every total: no usable date, a status the bank did not name, or not money that moved (cancelled, rejected, scheduled or zero). Absent when it counts"),
  transferWith: z.string().optional().describe("For a move between the owner's own accounts whose other side was found: that record's id"),
});

export const getSnapshot = operation({
  name: "finance_get_snapshot",
  title: "Get the whole analysed history",
  description: "Every stored transaction of every account, newest first, each with its id, its date and, when the analysis counts it, its kind and category (else why it doesn't): what the analysis tools would label it whatever range they were asked about. With each account's coverage and the same-payee decisions, so a list or search made from it picks what finance_list_transactions and finance_search_transactions would.",
  input: z.strictObject({}),
  output: z.object({
    transactions: z.array(snapshotTransactionSchema),
    knownFrom: isoDateSchema.optional().describe("Every synced account is stored from this date; earlier days are unknown for some"),
    storedFrom: z.record(z.string(), isoDateSchema).describe("Each synced account's ID and the date it is stored from, as a list or search of that account alone reports it"),
    samePayees: z.record(z.string(), z.string())
      .describe("Each payee key that counts under another, by same-payee decisions, and the key it counts under: search finds that payee for either key"),
    accountErrors: z.array(accountReadErrorSchema).optional().describe("Accounts not synced yet; their transactions are missing"),
    skipped: z.object({ missingDate: z.number().int(), unknownStatus: z.number().int() })
      .describe("Records left out of every total: no usable date, or a status the bank did not name"),
    dataAsOf: dataAsOfSchema.optional(),
  }),
  async run({ data }) {
    const history = await data.analyzed(WHOLE_HISTORY);
    const rowOf = listedRows(history);
    return {
      transactions: newestFirst(history.transactions).map((transaction) => {
        const { row, item } = rowOf(transaction);
        const date = resolveSpendingDate(transaction).effectiveDate;
        const dated = { ...row, ...(date === undefined ? {} : { date }) };
        if (item === undefined) return { ...dated, leftOut: leftOut(transaction) ?? "notMoney" };
        const transferWith = item.transferWith === undefined ? undefined : history.ids.get(item.transferWith.transaction);
        return { ...dated, ...(transferWith === undefined ? {} : { transferWith }) };
      }),
      ...(history.knownFrom === undefined ? {} : { knownFrom: history.knownFrom }),
      storedFrom: Object.fromEntries(history.storedFrom),
      samePayees: Object.fromEntries([...history.samePayees.decisions.keys()]
        .filter((key) => history.samePayees.isMerged(key))
        .map((key) => [key, history.samePayees.headOf(key)])),
      ...(history.unsynced.length === 0 ? {} : { accountErrors: history.unsynced }),
      skipped: history.skipped,
      ...(history.dataAsOf === undefined ? {} : { dataAsOf: history.dataAsOf }),
    };
  },
});
