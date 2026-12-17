// Decides, with the Workers AI decision model (Clef), the business name in each card payee's
// name, which payees are one under two names, then the spending category of each payee paid and
// the income category of each payee that sends money, from the stored history only: no bank is read, so
// this never counts against a bank's daily allowance. Run by the sync Workflow after each
// sync; see docs/payee-categories.md.
// Whom to ask, when to search and how much a run may spend live here; how Clef is asked
// lives in decision-model.ts.
import {
  CATEGORY_VERSION, decided, INCOME_CATEGORY_VERSION, payeeContexts, payeesDue, searchable,
  type CategoryDecisions, type IncomeCategory, type ModelCategory, type PayeeCategory, type PayeeContext,
} from "../analysis/categories";
import { analyzeTransactions } from "../analysis/classify";
import { merchantNamesDue, samePayeesDue, type DueFacts } from "../analysis/same-payee-pairs";
import { applies, type ModelSamePayee, type SamePayee } from "../analysis/same-payees";
import {
  askCategory, askMerchantNames, askSamePayee, CATEGORY_MODEL, GatewayRefused, INCOME_QUESTION, MERCHANT_NAMES_PER_CALL, searchWeb, SPENDING_QUESTION,
  type CategoryQuestion, type DecisionModel,
} from "./decision-model";
import { describeError, isMomentaryFailure, isStoreUnavailable } from "./errors";
import { storedData, WHOLE_HISTORY, type AnalyzedHistory } from "./stored-reads";
import type { TransactionStore } from "./transaction-store";

export { decisionModel, type DecisionModel } from "./decision-model";

/**
 * Gateway calls after which a run starts no new payee, pair or merchant-name call: one per 64 new card payees (merchant
 * names), two per same-payee pair (both orders), one per payee (spending or income), three for an unsure card payee (ask, search, ask again). Payees already
 * started finish, so a run ends a little above it (at most about 165). Under unified billing the gateway allows 200 calls a minute,
 * so a run stays below that. A larger backlog is worked through in rounds a minute apart, in the same sync (MAX_CATEGORY_ROUNDS in sync-workflow.ts).
 */
export const MAX_CALLS_PER_RUN = 150;
const CONCURRENCY = 6;

/** What one category question did. Every due payee is in exactly one of decided, failed and skipped. */
export interface CategoryCounts {
  payees: number;
  due: number;
  /** Answers saved this run. */
  decided: number;
  /** Of those, below the confidence threshold: kept for review, not applied. */
  uncertain: number;
  /** Of those, applied as transfers to or from the owner's own accounts. */
  transfers: number;
  /** Asked but nothing saved: the model call or the save failed. Asked again in a later round or the next sync. */
  failed: number;
  /** Due but not asked this run (one round of a sync): the call cap was reached, or the gateway refused a call (out of credit or rate limited) or the store failed, and the run stopped. */
  skipped: number;
}

/** Counts only: what the Workflow keeps and logs. The top-level counts are the spending categories'. */
export interface CategoriseResult extends CategoryCounts {
  /** Of the answers saved, kept from the first question because the second (after a paid search) failed. */
  keptFirst: number;
  /** Answers without an AI Gateway log id: the owner's corrections cannot be fed back. */
  unlogged: number;
  /**
   * Why the run stopped before the call cap: the gateway refused a call (402 out of credit, 429
   * rate limited) or the store could not be used (`:database_error` when only for a moment).
   */
  stoppedBy?: "gateway_refused:402" | "gateway_refused:429" | "store_unavailable" | "store_unavailable:database_error";
  /** Stored decisions left out because they no longer open or fit their schema: those payees counted as undecided. */
  unreadableDecisions: number;
  /** Web searches made for card payees the model was unsure about. */
  searched: number;
  /** Searches that failed: the model's first answer was kept. */
  searchFailed: number;
  /** Merchant names read from new card payees' names, first of all, under the same call cap. */
  merchantNames: {
    due: number;
    read: number;
    /** In a call or save that failed, or left unanswered. Asked again next run. */
    failed: number;
    /** Due but not asked this run (call cap, or the gateway refused a call). */
    skipped: number;
  };
  /** Income categories of payees that send money, asked after the spending ones, under the same call cap. Never searched. */
  income: CategoryCounts & {
    /** Of the answers saved, applied as money back: that income now counts as refunds. */
    moneyBack: number;
  };
  /** Same-payee questions, asked before the categories, under the same call cap. */
  samePayees: {
    due: number;
    /** Answers saved this run. */
    decided: number;
    /** Of those, sure enough that the two now count as one payee. */
    same: number;
    /** Asked but nothing saved. Asked again next run. */
    failed: number;
    /** Due but not asked this run (call cap, or the gateway refused a call). */
    skipped: number;
  };
}

/** How the web search for an unsure card payee went, if there was one. */
type Search = "none" | "found" | "empty" | "failed";

/** What deciding one payee came to. */
type Outcome =
  | { status: "decided"; decision: ModelCategory; search: Search }
  /** A search was paid for but the second question failed: the first answer is kept with what was found. */
  | { status: "kept_first"; decision: ModelCategory; search: "found"; error: unknown }
  | { status: "failed"; search: Search; error: unknown };

/** The run's gateway calls: how many were made, and whether the run must stop. */
class CallBudget {
  private calls = 0;
  /** Set once a failure stops the run; it stays stopped. */
  stoppedBy: CategoriseResult["stoppedBy"];

  /** Counts calls about to be made. */
  spend(calls = 1): void {
    this.calls += calls;
  }

  /** True once the run should start no new call. */
  get spent(): boolean {
    return this.stoppedBy !== undefined || this.calls >= MAX_CALLS_PER_RUN;
  }

  /**
   * Logs a failed step. A refusal (out of credit, rate limited) stops the run, as every further
   * call would be refused too; so does a store that cannot be used, as no answer could be saved.
   */
  failed(message: string, error: unknown, details: Record<string, string> = {}): void {
    if (error instanceof GatewayRefused) this.stoppedBy ??= `gateway_refused:${error.status}`;
    else if (isStoreUnavailable(error)) {
      this.stoppedBy ??= isMomentaryFailure(error.failure) ? "store_unavailable:database_error" : "store_unavailable";
    }
    console.warn(JSON.stringify({ message, model: CATEGORY_MODEL, ...details, ...describeError(error) }));
  }
}

export async function categorisePayees(store: TransactionStore, ai: DecisionModel, now = Date.now()): Promise<CategoriseResult> {
  const history = await readHistory(store);
  // Payees as the analysis counts them (same-payee decisions applied) get categories; payees as
  // their banks named them are what merchant names and same-payee pairs are about, so a pair
  // already applied is still seen, and asked again under a new question. A second analysis rather
  // than each transaction's bankPayee: that is set only where the decisions changed the payee, and
  // the two analyses can differ in kinds and refunds once decisions apply.
  const contexts = payeeContexts("out", history.analyzed, history.accounts, history.categories);
  const named = payeeContexts("out", analyzeTransactions(history.transactions, history.accounts, history.categories).analyzed, history.accounts, history.categories);
  const budget = new CallBudget();
  const cardPayees = new Set([...named].filter(([, context]) => searchable(context)).map(([key]) => key));

  // Merchant names first: a card payee's name without its town finds pairs the names alone miss.
  const names = await readMerchantNames(store, ai, named, cardPayees, budget, now);
  // Then same payees: a payee found to be another is not given a category of its own.
  const same = await decideSamePayees(store, ai, named, history.samePayees.decisions, { merchants: names.merchants, cardPayees }, budget, now);
  const due = payeesDue("out", contexts, history.categories, SPENDING_QUESTION.version).filter((key) => !same.nowSame.has(key));

  const outcomes: Outcome[] = [];
  const ask = (key: string, context: PayeeContext) => askForDecision(ai, budget, key, context, SPENDING_QUESTION, now);

  /**
   * Asks the model about one payee. When it is unsure about a card payee, the payee's name is
   * searched on the web once and the model asked again with what was found; the results are
   * kept with the answer, so later decisions reuse them without searching again.
   */
  const decide = async (key: string): Promise<Outcome> => {
    const web = history.categories.out.get(key)?.web;
    const context = web === undefined ? contexts.get(key)! : { ...contexts.get(key)!, web };
    const first = await ask(key, context);
    // Searched before, sure enough, taken for a person (never searched) or not paid by card.
    if (context.web !== undefined || decided(first) !== undefined || first.category === "people" || !searchable(context)) {
      return { status: "decided", decision: first, search: "none" };
    }
    budget.spend();
    let found;
    try {
      found = await searchWeb(ai, context.payee);
    } catch (error) {
      // Refused: keep nothing, so the payee is asked and searched again on a later run.
      if (error instanceof GatewayRefused) return { status: "failed", search: "none", error };
      console.warn(JSON.stringify({ message: "Web search failed", ...describeError(error) }));
      return { status: "decided", decision: first, search: "failed" };
    }
    // Nothing found is kept too, so the payee is not searched again.
    const searchedFirst = { ...first, web: found };
    if (found.length === 0) return { status: "decided", decision: searchedFirst, search: "empty" };
    try {
      return { status: "decided", decision: await ask(key, { ...context, web: found }), search: "found" };
    } catch (error) {
      // The search was paid for: keep the first answer with what was found.
      return { status: "kept_first", decision: searchedFirst, search: "found", error };
    }
  };

  /** Decides one payee and saves the answer at once, so a later failure loses no paid answer. */
  const decideAndSave = async (key: string): Promise<Outcome> => {
    let outcome: Outcome;
    try {
      outcome = await decide(key);
    } catch (error) {
      return { status: "failed", search: "none", error };
    }
    if (outcome.status === "failed") return outcome;
    try {
      await store.savePayeeCategories("out", [outcome.decision]);
    } catch (error) {
      // Only one error goes on: the second question's, which kept_first carries, is logged here.
      if (outcome.status === "kept_first") budget.failed("Second category question failed", outcome.error);
      return { status: "failed", search: outcome.search, error };
    }
    return outcome;
  };

  await inPool(due, CONCURRENCY, () => budget.spent, async (key) => {
    const outcome = await decideAndSave(key);
    outcomes.push(outcome);
    if (outcome.status !== "decided") {
      budget.failed(outcome.status === "failed" ? "Category decision failed" : "Second category question failed", outcome.error);
    }
  });

  // Then income payees, under what is left of the same budget, as they count now.
  const latest = await readAgain(store, history, outcomes.some(({ status }) => status !== "failed"), budget);
  const incomeFrom = latest ?? history;
  const income = await decideIncome(store, ai, payeeContexts("in", incomeFrom.analyzed, incomeFrom.accounts, incomeFrom.categories),
    incomeFrom.categories, same.nowSame, budget, now, latest !== undefined);

  const decisions = outcomes.flatMap((outcome) => outcome.status === "failed" ? [] : [outcome.decision]);
  const result: CategoriseResult = {
    ...tally(contexts.size, due.length, decisions, outcomes.filter(({ status }) => status === "failed").length),
    keptFirst: outcomes.filter(({ status }) => status === "kept_first").length,
    unlogged: decisions.filter(({ logId }) => logId === undefined).length,
    ...(budget.stoppedBy === undefined ? {} : { stoppedBy: budget.stoppedBy }),
    unreadableDecisions: store.unreadablePayeeRows,
    searched: outcomes.filter(({ search }) => search !== "none").length,
    searchFailed: outcomes.filter(({ search }) => search === "failed").length,
    merchantNames: names.result,
    samePayees: same.result,
    income,
  };
  console.log(JSON.stringify({
    message: "Payee categories", model: CATEGORY_MODEL, version: CATEGORY_VERSION, incomeVersion: INCOME_CATEGORY_VERSION, ...result,
  }));
  return result;
}

/** The stored history the categories are decided from: all of it, so every payee the app lists has one. */
function readHistory(store: TransactionStore): Promise<AnalyzedHistory> {
  return storedData(store).analyzed(WHOLE_HISTORY);
}

/**
 * The history again once this run saved spending categories, so income is asked about as it now
 * counts: a payee just put in transfers has no payments left that make its money in look like
 * refunds. Undefined when it cannot be read: the income questions then wait for the next run,
 * as answers from the first read could be wrong and would be kept until the payee's history doubles.
 */
async function readAgain(store: TransactionStore, first: AnalyzedHistory, changed: boolean, budget: CallBudget): Promise<AnalyzedHistory | undefined> {
  if (!changed) return first;
  try {
    return await readHistory(store);
  } catch (error) {
    budget.failed("History unreadable before the income categories", error);
    return undefined;
  }
}

/** Asks the model one category question about a payee (one call of the budget), as the decision to store. */
async function askForDecision<C extends string>(
  ai: DecisionModel,
  budget: CallBudget,
  key: string,
  context: PayeeContext,
  question: CategoryQuestion<C>,
  now: number,
): Promise<ModelCategory<C>> {
  budget.spend();
  return { payeeKey: key, source: "model", basedOnTransactions: context.transactions, decidedAt: now, ...await askCategory(ai, context, question) };
}

/**
 * Asks for the income category of every due payee that sends money, and saves each answer at
 * once. With `ask` false, counts the due payees as skipped and asks none.
 */
async function decideIncome(
  store: TransactionStore,
  ai: DecisionModel,
  contexts: ReadonlyMap<string, PayeeContext>,
  categories: CategoryDecisions,
  nowSame: ReadonlySet<string>,
  budget: CallBudget,
  now: number,
  ask: boolean,
): Promise<CategoriseResult["income"]> {
  const due = payeesDue("in", contexts, categories, INCOME_QUESTION.version).filter((key) => !nowSame.has(key));
  const decisions: ModelCategory<IncomeCategory>[] = [];
  let failed = 0;
  await inPool(due, CONCURRENCY, () => !ask || budget.spent, async (key) => {
    try {
      const decision = await askForDecision(ai, budget, key, contexts.get(key)!, INCOME_QUESTION, now);
      await store.savePayeeCategories("in", [decision]);
      decisions.push(decision);
    } catch (error) {
      failed += 1;
      budget.failed("Income category decision failed", error);
    }
  });
  return {
    ...tally(contexts.size, due.length, decisions, failed),
    moneyBack: decisions.filter((decision) => decided(decision) === "money_back").length,
  };
}

function tally<C extends string>(payees: number, due: number, decisions: ReadonlyArray<PayeeCategory<C>>, failed: number): CategoryCounts {
  return {
    payees,
    due,
    decided: decisions.length,
    uncertain: decisions.filter((decision) => decided(decision) === undefined).length,
    transfers: decisions.filter((decision) => decided(decision) === "transfers").length,
    failed,
    skipped: due - decisions.length - failed,
  };
}

/** Reads the merchant name of every card payee not read yet, MERCHANT_NAMES_PER_CALL per call, and returns every payee's merchant name. */
async function readMerchantNames(
  store: TransactionStore,
  ai: DecisionModel,
  contexts: ReadonlyMap<string, PayeeContext>,
  cardPayees: ReadonlySet<string>,
  budget: CallBudget,
  now: number,
): Promise<{ merchants: Map<string, string>; result: CategoriseResult["merchantNames"] }> {
  const stored = await store.merchantNames();
  const due = merchantNamesDue([...cardPayees].map((key) => ({ key, name: contexts.get(key)!.payee })), stored);
  let read = 0;
  let failed = 0;
  for (let start = 0; start < due.length && !budget.spent; start += MERCHANT_NAMES_PER_CALL) {
    const batch = due.slice(start, start + MERCHANT_NAMES_PER_CALL);
    budget.spend();
    try {
      // Payees Clef left unanswered are counted failed and asked again next run; the rest are kept.
      const entries = (await askMerchantNames(ai, batch)).map((answer) => ({ ...answer, decidedAt: now }));
      await store.saveMerchantNames(entries);
      for (const entry of entries) stored.set(entry.payeeKey, entry);
      read += entries.length;
      // askMerchantNames logs why.
      failed += batch.length - entries.length;
    } catch (error) {
      failed += batch.length;
      budget.failed("Merchant names failed", error);
    }
  }
  const merchants = new Map([...stored].map(([key, { merchant }]) => [key, merchant]));
  return { merchants, result: { due: due.length, read, failed, skipped: due.length - read - failed } };
}

/**
 * Asks about every due same-payee pair (two calls: both orders) and saves each answer at once.
 * Returns the payees that now count as another.
 */
async function decideSamePayees(
  store: TransactionStore,
  ai: DecisionModel,
  contexts: ReadonlyMap<string, PayeeContext>,
  stored: ReadonlyMap<string, SamePayee>,
  facts: DueFacts,
  budget: CallBudget,
  now: number,
): Promise<{ nowSame: Set<string>; result: CategoriseResult["samePayees"] }> {
  const { due, stale } = samePayeesDue(new Map([...contexts].map(([key, context]) => [key, context.transactions])), stored, facts);
  // Only answers from before this run: the owner may have decided since it read them.
  await store.removeSamePayees(stale, now);
  const decisions: ModelSamePayee[] = [];
  let failed = 0;
  await inPool(due, CONCURRENCY, () => budget.spent, async ({ payeeKey, sameAsKey }) => {
    const payee = contexts.get(payeeKey)!;
    const sameAs = contexts.get(sameAsKey)!;
    budget.spend(2);
    try {
      const decision: ModelSamePayee = {
        payeeKey, payee: payee.payee, sameAsKey, sameAs: sameAs.payee, source: "model", decidedAt: now, ...await askSamePayee(ai, payee, sameAs),
      };
      await store.saveSamePayees([decision]);
      decisions.push(decision);
    } catch (error) {
      failed += 1;
      // Which pair, without its names: the same id every run, so a pair that always fails shows.
      budget.failed("Same-payee decision failed", error, { pair: await pairId(payeeKey, sameAsKey) });
    }
  });
  const nowSame = new Set(decisions.filter(applies).map(({ payeeKey }) => payeeKey));
  return {
    nowSame,
    result: { due: due.length, decided: decisions.length, same: nowSame.size, failed, skipped: due.length - decisions.length - failed },
  };
}

/** A short, stable id of a payee pair for the logs, which never name payees. */
async function pairId(payeeKey: string, sameAsKey: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${payeeKey}\u0000${sameAsKey}`)));
  return [...digest.slice(0, 6)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** Runs `work` over `items`, at most `limit` at a time, starting no more once `stop` says so. */
async function inPool<T>(items: readonly T[], limit: number, stop: () => boolean, work: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length && !stop()) await work(items[next++]!);
  }));
}
