import { z } from "zod";
import {
  CONFIDENCE_THRESHOLD,
  describePayee,
  KIND_CHANGE_THRESHOLD,
  incomeCategorySchema,
  payeeChoiceSchema,
  payeesOf,
  categoryDirectionSchema,
  categorySchema,
  categorySourceSchema,
  decidedBySchema,
  spendingCategorySchema,
  type Category,
  type CategoryDirection,
} from "../analysis/categories";
import { payeeKey as normalizePayeeKey } from "../analysis/payee";
import { lookbackRange, type DateRange } from "../analysis/periods";
import { todayIsoDate } from "../lib/dates";
import { PublicError } from "../errors";
import { WHOLE_HISTORY, type AnalyzedHistory } from "../store/stored-reads";
import { analyze, dataAsOfSchema, MAX_LOOKBACK_MONTHS } from "./common";
import { operation } from "./operation";

/** `category` as one of `list`'s (null stays null), or a refusal naming the list. */
function asCategory<C extends string>(list: z.ZodType<C>, category: string | null, name: string): C | null {
  if (category === null) return null;
  const parsed = list.safeParse(category);
  if (!parsed.success) throw new PublicError(`"${category}" is not a ${name} category.`, "invalid_category");
  return parsed.data;
}

/** A payee key as the analysis keys payees ("Pret A Manger Ltd" and "pret a manger" are one). */
function requirePayeeKey(raw: string): string {
  const key = normalizePayeeKey(raw);
  if (key === "") throw new PublicError("Payee keys must contain letters or digits.", "invalid_payee");
  return key;
}

const payeeCategorySchema = z.object({
  payeeKey: z.string(),
  payee: z.string(),
  category: categorySchema.describe("The category that applies; uncategorised when undecided or the model was unsure"),
  source: categorySourceSchema.optional().describe("Who decided it; kind: all its money in is called cashback by the bank, so money_back while no income category applies; absent when undecided"),
  fromList: categoryDirectionSchema.optional()
    .describe("Set in the other list: the owner's transfers there decides this direction's money too, until the owner sets this list's own category"),
  modelChoice: categorySchema.optional().describe("The model's choice, also when it was too unsure for it to apply"),
  confidence: z.number().optional().describe("The model's confidence, 0 to 1"),
  alternatives: z.record(z.string(), z.number()).optional().describe("Other options the model gave at least 10% probability"),
  transactions: z.number().int().describe("Transactions with this payee in the period: payments to it (out) or income from it (in)"),
  lastDate: z.string(),
  alsoKnownAs: z.array(z.object({
    payeeKey: z.string().describe("The name's own key: pass it to finance_set_same_payee to keep it apart"),
    payee: z.string(),
    source: decidedBySchema.describe("Who decided the name is this payee"),
  })).optional().describe("Other names decided to count as this payee, also ones not paid in the period; undo one with finance_set_same_payee"),
});

/** One list as finance_list_payee_categories gives it. */
const payeeListSchema = z.object({
  payees: z.array(payeeCategorySchema),
  totals: z.object({
    payees: z.number().int(),
    byYou: z.number().int(),
    byModel: z.number().int(),
    byWording: z.number().int().describe("money_back by the bank's cashback wording (source kind)"),
    undecided: z.number().int(),
  }),
});

const payeeCategoriesInput = z.object({
  direction: categoryDirectionSchema.default("out")
    .describe("out: payees paid, with their spending category; in: payees sending income, with their income category"),
  lookbackMonths: z.number().int().min(1).max(MAX_LOOKBACK_MONTHS).optional().describe("Only payees of the last N months; omit for all"),
  filter: z.enum(["all", "undecided", "model"]).default("all")
    .describe("undecided: uncategorised payees only; model: every answer of the model, including those too unsure to apply, to review them"),
  category: payeeChoiceSchema.optional().describe("Only payees in this category (of the direction asked)"),
  limit: z.number().int().min(1).max(1000).default(100).describe("Payees to list, most transactions first"),
});

const payeeCategoriesOutputSchema = payeeListSchema.extend({ dataAsOf: dataAsOfSchema.optional() });

/** The most payees one answer to a model lists: about 20,500 tokens on a year-plus real history (counted 2026-12-16). */
export const MAX_MODEL_PAYEES = 150;

export const listPayeeCategories = operation({
  name: "finance_list_payee_categories",
  title: "List payee categories",
  description:
    `The spending category of every payee paid (direction out), or the income category of every payee sending income (direction in), who decided it (the decision model, the owner, or kind: cashback wording) and how sure the model was: to review categories and find payees still uncategorised; correct one with finance_set_payee_category. A model answer below ${CONFIDENCE_THRESHOLD} confidence (${KIND_CHANGE_THRESHOLD} for transfers, money_back) does not apply: it shows as uncategorised. New payees are categorised after each sync.`,
  input: payeeCategoriesInput,
  // A model's client cuts answers at about 25,000 tokens (Claude Code); on a year-plus real
  // history 250 payees came to about 28,700 (counted, 2026-12-16). The app reads them all.
  mcpInput: payeeCategoriesInput.extend({
    limit: z.number().int().min(1).max(MAX_MODEL_PAYEES).default(100).describe("Payees to list, most transactions first"),
  }),
  output: payeeCategoriesOutputSchema,
  // Each other name as just the name: its key is the name normalized, so the name works as one.
  mcpOutput: {
    schema: payeeCategoriesOutputSchema.extend({
      payees: z.array(payeeCategorySchema.extend({
        alsoKnownAs: z.array(z.string()).optional()
          .describe("Other names decided to count as this payee, also ones not paid in the period; keep one apart with finance_set_same_payee, the name as payeeKey"),
      })),
    }),
    shape: (output) => ({
      ...output,
      payees: output.payees.map(({ alsoKnownAs, ...payee }) =>
        alsoKnownAs === undefined ? payee : { ...payee, alsoKnownAs: alsoKnownAs.map(({ payee: name }) => name) }),
    }),
  },
  async run({ data }, { direction, lookbackMonths, filter, category, limit }) {
    // Read as the analysis tools read, so a payee's count matches its breakdown group.
    const { history, items } = await analyze(data, payeeRange(lookbackMonths), undefined);
    return {
      ...payeeList(direction, items, history, { filter, category, limit }),
      ...(history.dataAsOf === undefined ? {} : { dataAsOf: history.dataAsOf }),
    };
  },
});

/** Most payees one list of the app holds: as many as finance_list_payee_categories gives it. */
const APP_LIST_LIMIT = 1000;

export const getPayeeLists = operation({
  name: "finance_get_payee_lists",
  title: "Get both payee category lists",
  description:
    "Every payee paid with its spending category (out) and every payee sending income with its income category (in), each as finance_list_payee_categories lists it unfiltered, from one read: for the app, which loads both whole after each change.",
  input: z.strictObject({
    lookbackMonths: payeeCategoriesInput.shape.lookbackMonths,
  }),
  output: z.object({ out: payeeListSchema, in: payeeListSchema, dataAsOf: dataAsOfSchema.optional() }),
  async run({ data }, { lookbackMonths }) {
    const { history, items } = await analyze(data, payeeRange(lookbackMonths), undefined);
    const whole = { filter: "all", limit: APP_LIST_LIMIT } as const;
    return {
      out: payeeList("out", items, history, whole),
      in: payeeList("in", items, history, whole),
      ...(history.dataAsOf === undefined ? {} : { dataAsOf: history.dataAsOf }),
    };
  },
});

/** The last `lookbackMonths` months, or all stored history without them. */
function payeeRange(lookbackMonths: number | undefined): DateRange {
  return lookbackMonths === undefined ? WHOLE_HISTORY : lookbackRange(todayIsoDate(), lookbackMonths);
}

/** One list's payees, filtered and busiest first, with totals over the whole list. */
function payeeList(
  direction: CategoryDirection,
  items: AnalyzedHistory["analyzed"],
  history: Pick<AnalyzedHistory, "categories" | "samePayees">,
  { filter, category, limit }: { filter: "all" | "undecided" | "model"; category?: Category | undefined; limit: number },
): z.infer<typeof payeeListSchema> {
  // Payees by the rules, so payees moved to transfers or money back by their category are listed too.
  const all = [...payeesOf(direction, items, history.categories)].map(([payeeKey, items]) => {
    const names = history.samePayees.aliasesOf(payeeKey).map(({ payeeKey: key, payee, source }) => ({ payeeKey: key, payee, source }));
    return {
      payeeKey,
      payee: items.at(-1)!.payee.name,
      ...describePayee(direction, payeeKey, items, history.categories),
      transactions: items.length,
      lastDate: items.at(-1)!.date,
      ...(names.length === 0 ? {} : { alsoKnownAs: names }),
    };
  });
  return {
    payees: all
      // model: every answer of the model, applied or too unsure to apply.
      .filter((payee) => filter === "all" || (filter === "undecided" ? payee.category === "uncategorised" : payee.modelChoice !== undefined))
      .filter((payee) => category === undefined || payee.category === category)
      .sort((left, right) => right.transactions - left.transactions || left.payee.localeCompare(right.payee))
      .slice(0, limit),
    totals: {
      payees: all.length,
      byYou: all.filter(({ source }) => source === "you").length,
      byModel: all.filter(({ source }) => source === "model").length,
      byWording: all.filter(({ source }) => source === "kind").length,
      undecided: all.filter(({ category: current }) => current === "uncategorised").length,
    },
  };
}

export const setPayeeCategory = operation({
  name: "finance_set_payee_category",
  title: "Set a payee's category",
  description:
    `Set one payee's category, for all its transactions past and future: its spending category (direction out, the default) or the income category of the money it sends (direction in). A payee a friend, say, can have both. The owner's choice always wins over the model's and is never changed by it. transfers marks a payee as one of the owner's own accounts: its money then counts as internal transfers, not spending or income, both ways unless the owner set the other direction too. Otherwise each category covers only its direction's money. The income category money_back (cashback, rewards, referral bonuses, a share paid back) makes its income count as refunds, never income. Pass category null to hand the payee back to the model, which decides it again after the next sync. A name merged into another payee (alsoKnownAs) sets that payee's category, whose key is returned; null also hands back the categories set on its merged names. Only change a category when the owner asks or confirms.`,
  input: z.object({
    payeeKey: z.string().min(1).max(200).describe("payeeKey from finance_list_payee_categories, a breakdown or a transaction"),
    direction: categoryDirectionSchema.default("out").describe("out: the spending category; in: the income category"),
    category: payeeChoiceSchema.nullable()
      .describe("The category (a spending one for out, an income one for in), or null to let the model decide again"),
  }),
  output: z.object({
    payeeKey: z.string(),
    direction: categoryDirectionSchema,
    category: categorySchema.nullable(),
    source: decidedBySchema,
  }),
  effect: "writes",
  async run({ data }, { payeeKey, direction, category }) {
    const key = requirePayeeKey(payeeKey);
    const saved = await data.setCategory(key, direction === "out"
      ? { direction, category: asCategory(spendingCategorySchema, category, "spending") }
      : { direction, category: asCategory(incomeCategorySchema, category, "income") });
    return { payeeKey: saved, direction, category, source: category === null ? "model" as const : "you" as const };
  },
});

export const setSamePayee = operation({
  name: "finance_set_same_payee",
  title: "Set whether a payee is another one",
  description:
    "Say whether a payee is another payee under a different name, such as a card terminal's name cut short with a town added (\"GO-MOBILE.IT - RICARIC MILANO\" for \"Go-mobile.it - Ricarica\"). Its transactions then count under the other payee everywhere: spending, recurring payments, reviews, search and categories. A category the owner set on the name counts for the other payee while that payee has none of the owner's. The model decides likely pairs after each sync; finance_list_payee_categories shows them as alsoKnownAs. Pass sameAsKey null to keep the payee apart, also from the model's later answers; to undo a merge, pass the merged name from alsoKnownAs as payeeKey (a payee's name works as its key), as transactions and breakdowns show the payee it counts under. The owner's choice always wins. Only change it when the owner asks or confirms.",
  input: z.object({
    payeeKey: z.string().min(1).max(200).describe("The payee to merge or keep apart: a name from alsoKnownAs, or a payeeKey from a transaction or a breakdown"),
    sameAsKey: z.string().min(1).max(200).nullable().describe("The payee it is the same as, or null to keep it apart"),
  }),
  output: z.object({
    payeeKey: z.string(),
    sameAsKey: z.string().nullable(),
  }),
  effect: "writes",
  async run({ data }, { payeeKey, sameAsKey }) {
    const key = requirePayeeKey(payeeKey);
    const target = sameAsKey === null ? null : requirePayeeKey(sameAsKey);
    if (key === target) throw new PublicError("A payee cannot be the same as itself.", "invalid_payee");
    const { history, items } = await analyze(data, WHOLE_HISTORY, undefined);
    // Every name a payee is known by: in stored decisions, as it counts after them, and as the banks gave it.
    const names = new Map<string, string>();
    for (const entry of history.samePayees.decisions.values()) {
      names.set(entry.payeeKey, entry.payee);
      if (entry.sameAsKey !== "") names.set(entry.sameAsKey, entry.sameAs);
    }
    for (const { payee, bankPayee } of items) names.set(payee.key, payee.name).set(bankPayee.key, bankPayee.name);
    const stored = history.samePayees.decisions.get(key);
    const name = names.get(key);
    if (name === undefined) throw new PublicError(`No payee with key "${key}" in the stored history.`, "unknown_payee");
    const base = { payeeKey: key, payee: name, source: "you" as const, decidedAt: Date.now() };
    if (target === null) {
      // Not merged itself, but other names count under it: those are what the owner means to keep apart.
      const merged = history.samePayees.isMerged(key) ? [] : history.samePayees.aliasesOf(key).map(({ payeeKey: alias }) => `"${alias}"`);
      if (merged.length > 0) {
        throw new PublicError(`Other names count under "${key}"; it is not merged itself. Keep one of them apart by its own key: ${merged.join(", ")}.`, "invalid_payee");
      }
      await data.setSamePayee({ ...base, sameAsKey: stored?.sameAsKey ?? "", sameAs: stored?.sameAs ?? "", same: false });
      return { payeeKey: key, sameAsKey: null };
    }
    const sameAs = names.get(target);
    if (sameAs === undefined) throw new PublicError(`No payee with key "${target}" in the stored history.`, "unknown_payee");
    const decision = { ...base, sameAsKey: target, sameAs, same: true };
    // Checked with this decision in place: it must not lead back to the payee, however long the chain.
    if (history.samePayees.with(decision).loopsBack(key)) {
      throw new PublicError(`"${target}" already counts as "${key}": keep one of them apart first.`, "invalid_payee");
    }
    await data.setSamePayee(decision);
    return { payeeKey: key, sameAsKey: target };
  },
});
