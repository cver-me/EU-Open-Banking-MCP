// The Workers AI binding as payee categories, merchant names and same-payee decisions use it, always through this project's
// AI Gateway: its logs keep each question and answer (and each web search) for review, and
// the owner's corrections are attached to them as feedback (docs/payee-categories.md).
// Everything about how Clef is asked lives here; categorise.ts decides whom to ask.
import { z } from "zod";
import {
  CATEGORY_VERSION,
  INCOME_CATEGORIES,
  INCOME_CATEGORY_VERSION,
  incomeCategorySchema,
  SPENDING_CATEGORIES,
  spendingCategorySchema,
  squeeze,
  type IncomeCategory,
  type ModelCategory,
  type PayeeCategory,
  type PayeeContext,
  type SpendingCategory,
  type WebResult,
} from "../analysis/categories";
import { MAX_PLACE_WORDS, MERCHANT_NAME_VERSION, SAME_PAYEE_VERSION, type MerchantName } from "../analysis/same-payee-pairs";
import type { ModelSamePayee } from "../analysis/same-payees";
import { nameWords, type Payee } from "../analysis/payee";
import { describeError } from "./errors";

/**
 * Clef 2, since 11 December 2026: same questions, answers and price as Clef (27B), which on the review run was
 * confident on far more payees than Clef-flash, and right where they differed. Answers stored under Clef are kept.
 */
export const CATEGORY_MODEL = "clef-2";

type Metadata = Record<string, string | number | boolean | null>;

/** The Workers AI binding's calls the decisions use. */
export interface WorkersAi {
  run(model: string, input: unknown, options: {
    gateway: { id: string; metadata?: Metadata; collectLog?: boolean };
    returnRawResponse: true;
  }): Promise<Response>;
  gateway(id: string): {
    patchLog(logId: string, data: { feedback?: -1 | 1 | null; score?: number | null; metadata?: Metadata }): Promise<void>;
  };
  websearch(request: { gatewayId: string; query: string; provider?: string; limit?: number }): Promise<Response>;
}

/** Workers AI and the AI Gateway every call goes through (logs on, no cache; capped at 10,000 logs). */
export interface DecisionModel extends WorkersAi {
  readonly gatewayId: string;
}

/** The Workers AI binding with the deployment's AI Gateway (its AI_GATEWAY_ID setting); none without the binding. */
export function decisionModel(ai: WorkersAi | undefined, gatewayId: string): DecisionModel | undefined {
  if (ai === undefined) return undefined;
  return {
    gatewayId,
    run: (model, input, options) => ai.run(model, input, options),
    gateway: (id) => ai.gateway(id),
    websearch: (request) => ai.websearch(request),
  };
}

const INSTRUCTIONS =
  "Which spending category fits this payee best? The state describes one payee from the account holder's own bank history: " +
  "its name, the raw bank descriptions, the bank's payment types, typical amounts, original currencies of payments made abroad, " +
  "and which banks paid it. Names come from card terminals: often truncated, with a town, street or motorway exit appended. " +
  "accountHolders are the holder's own names: payments to them are transfers between their own accounts.";
/** Added only when the state carries web search results. */
const WEB_INSTRUCTIONS =
  " web lists the top web search results for the payee name: they usually say what kind of business it is, " +
  "but can be about a different business with a similar name.";

/** Clef's answer to one `choice` question. */
const choiceAnswer = z.object({ choice: z.string(), probabilities: z.record(z.string(), z.number()) });

const answerSchema = z.object({
  answers: z.object({
    category: choiceAnswer.extend({ confidence: z.number() }),
  }),
});

const INCOME_INSTRUCTIONS =
  "Which income category fits this payee best? The state describes one payee that sends the account holder money, from the holder's " +
  "own bank history: its name, the raw bank descriptions, the bank's payment types, typical amounts and which banks received it. " +
  "accountHolders are the holder's own names: money from them is a transfer between their own accounts, and a person sharing the " +
  "holder's surname is likely family. Cashback, rewards and referral or sign-up bonuses from a bank or app are money back, as is a " +
  "private person sending their share of something the holder paid for.";

/** One category question: its options with the criteria the model sees, its instructions and its version. */
export interface CategoryQuestion<C extends string> {
  criteria: Readonly<Record<C, string>>;
  schema: z.ZodType<C>;
  instructions: string;
  version: number;
  /** In the gateway log's metadata, as the other questions name theirs. */
  name: string;
}

/** Which spending category fits a payee paid by the owner. */
export const SPENDING_QUESTION: CategoryQuestion<SpendingCategory> = {
  criteria: SPENDING_CATEGORIES, schema: spendingCategorySchema, instructions: INSTRUCTIONS, version: CATEGORY_VERSION, name: "spending_category",
};

/** Which income category fits a payee that sends the owner money. Never searched on the web: mostly people, banks and employers. */
export const INCOME_QUESTION: CategoryQuestion<IncomeCategory> = {
  criteria: INCOME_CATEGORIES, schema: incomeCategorySchema, instructions: INCOME_INSTRUCTIONS, version: INCOME_CATEGORY_VERSION, name: "income_category",
};

/** The model's answer about one payee, ready to store: everything but who it is, how much it saw and when. */
export type CategoryAnswer<C extends string = SpendingCategory> = Omit<ModelCategory<C>, "payeeKey" | "source" | "basedOnTransactions" | "decidedAt">;

/** Asks Clef which category fits a payee. Web results go in the state only when there are some. */
export async function askCategory<C extends string>(
  ai: DecisionModel,
  context: PayeeContext,
  question: CategoryQuestion<C>,
): Promise<CategoryAnswer<C>> {
  const { web, ...facts } = context;
  const withWeb = web !== undefined && web.length > 0;
  const { output, logId } = await runThroughGateway(ai, `@cf/cloudflare/${CATEGORY_MODEL}`, {
    model: CATEGORY_MODEL,
    state: withWeb ? context : facts,
    questions: {
      category: { type: "choice", instructions: withWeb ? question.instructions + WEB_INSTRUCTIONS : question.instructions, criteria: question.criteria },
    },
  }, {
    question: question.name, version: question.version, transactions: context.transactions, web: withWeb,
  });
  const { choice, probabilities, confidence } = answerSchema.parse(output).answers.category;
  return {
    category: question.schema.parse(choice),
    confidence: round(confidence),
    probabilities: Object.fromEntries(Object.entries(probabilities)
      .filter(([, probability]) => probability >= 0.01)
      .map(([option, probability]) => [option, round(probability)])),
    version: question.version,
    ...(logId === undefined ? {} : { logId }),
    ...(web === undefined ? {} : { web }),
  };
}

const SAME_PAYEE_INSTRUCTIONS =
  "Are these two payees from the account holder's own bank history the same merchant, business or person? The state describes both: " +
  "their names, the raw bank descriptions, the bank's payment types, typical amounts and which banks paid them. Names come from card terminals: " +
  "often truncated, with a town, street or motorway exit appended, and different banks write the same merchant differently. " +
  "Branches of one chain count as the same merchant. A payment processor (PayPal, SumUp, Square, Stripe) followed by another name is that other " +
  "business, so two payees that share only the processor's name are different.";

const SAME_PAYEE_OPTIONS = {
  same: "The same merchant, business or person under two names",
  different: "Two different merchants, businesses or people",
};

/** The model's answer about two payees, ready to store: everything but who they are and when. */
export type SamePayeeAnswer = Pick<ModelSamePayee, "same" | "confidence" | "version" | "logId">;

/**
 * Asks Clef whether two payees are one, in both orders, and averages the two: Clef leans towards
 * one of the two positions (on real pairs P(same) moved by up to 0.29 with the order), so one
 * order alone can push a pair across the threshold. `payee` is the payee asked about, `sameAs`
 * the payee it may count under. The log kept is the first order's (`sameAs` first).
 */
export async function askSamePayee(ai: DecisionModel, payee: PayeeContext, sameAs: PayeeContext): Promise<SamePayeeAnswer> {
  const [inOrder, swapped] = await Promise.all([
    askSamePayeeOnce(ai, sameAs, payee, "first"),
    askSamePayeeOnce(ai, payee, sameAs, "swapped"),
  ]);
  const confidence = round((inOrder.pSame + swapped.pSame) / 2);
  return {
    same: confidence >= 0.5,
    // The probability of "same", so a "different" answer near the line still says how close it was.
    confidence,
    version: SAME_PAYEE_VERSION,
    ...(inOrder.logId === undefined ? {} : { logId: inOrder.logId }),
  };
}

async function askSamePayeeOnce(
  ai: DecisionModel,
  first: PayeeContext,
  second: PayeeContext,
  order: "first" | "swapped",
): Promise<{ pSame: number; logId?: string }> {
  const strip = ({ web: _web, accountHolders: _holders, ...facts }: PayeeContext) => facts;
  const { output, logId } = await runThroughGateway(ai, `@cf/cloudflare/${CATEGORY_MODEL}`, {
    model: CATEGORY_MODEL,
    state: { first: strip(first), second: strip(second) },
    questions: { same: { type: "choice", instructions: SAME_PAYEE_INSTRUCTIONS, criteria: SAME_PAYEE_OPTIONS } },
  }, { question: "same_payee", version: SAME_PAYEE_VERSION, order });
  // A missing probability is never taken as certain: the parse fails and the pair is asked again next run.
  const pSame = samePayeeAnswerSchema.parse(output).answers.same.probabilities.same;
  return logId === undefined ? { pSame } : { pSame, logId };
}

const samePayeeAnswerSchema = z.object({
  answers: z.object({
    same: z.object({
      choice: z.enum(["same", "different"]),
      probabilities: z.looseObject({ same: z.number().min(0).max(1) }),
    }),
  }),
});

/** Clef takes at most 64 questions in one request. */
export const MERCHANT_NAMES_PER_CALL = 64;

const merchantNameInstructions = (name: string) =>
  "Card payment records give a business name, often followed by the town or city where the card was used " +
  `(sometimes cut short) or a country code; many records have no place at all. In "${name}", where does the business name end? ` +
  "A place that is part of the business's own name stays in the name.";

/** The model's reading of one card payee's name, ready to store: everything but when. */
export type MerchantNameAnswer = Omit<MerchantName, "decidedAt">;

/**
 * Asks Clef where the business name ends in each payee's name, one `choice` question per payee
 * in a single call (at most MERCHANT_NAMES_PER_CALL): Clef writes no text, so every cut of up to
 * MAX_PLACE_WORDS words is an option ("Wise" then the place "Bruxelles", or all of it a name).
 * Payees Clef left unanswered are not in the result.
 */
export async function askMerchantNames(ai: DecisionModel, payees: readonly Payee[]): Promise<MerchantNameAnswer[]> {
  const cuts = payees.map(({ name }) => {
    const words = nameWords(name);
    return Array.from({ length: Math.min(MAX_PLACE_WORDS, words.length - 1) + 1 }, (_, drop) => ({
      option: `drop_${drop}`,
      merchant: words.slice(0, words.length - drop).join(" "),
      place: words.slice(words.length - drop).join(" "),
    }));
  });
  const questions = Object.fromEntries(cuts.map((options, index) => [`payee_${index}`, {
    type: "choice",
    // The first option is the whole name, its words as written.
    instructions: merchantNameInstructions(options[0]!.merchant),
    criteria: Object.fromEntries(options.map(({ option, merchant, place }) => [option,
      place === "" ? `"${merchant}": all of it is the business name, no place after it` : `"${merchant}" is the business name, then the place "${place}"`])),
  }]));
  const { output, logId } = await runThroughGateway(ai, `@cf/cloudflare/${CATEGORY_MODEL}`, {
    model: CATEGORY_MODEL,
    state: "Payee names from the account holder's card payments, across several banks.",
    questions,
  }, { question: "merchant_name", version: MERCHANT_NAME_VERSION, payees: payees.length });
  const { answers } = merchantNameAnswerSchema.parse(output);
  // Each answer on its own: one malformed answer leaves out its payee, not the batch. A payee left
  // out is asked again next run.
  const left = { unanswered: 0, malformed: 0, notOffered: 0, noProbability: 0 };
  const read = payees.flatMap(({ key, name }, index) => {
    const raw = answers[`payee_${index}`];
    if (raw === undefined) return (left.unanswered += 1, []);
    const answer = choiceAnswer.safeParse(raw);
    if (!answer.success) return (left.malformed += 1, []);
    const cut = cuts[index]!.find(({ option }) => option === answer.data.choice);
    if (cut === undefined) return (left.notOffered += 1, []);
    const confidence = answer.data.probabilities[cut.option];
    if (confidence === undefined) return (left.noProbability += 1, []);
    return [{
      payeeKey: key, payee: name, merchant: cut.merchant, confidence: round(confidence),
      version: MERCHANT_NAME_VERSION, ...(logId === undefined ? {} : { logId }),
    }];
  });
  if (read.length < payees.length) {
    console.warn(JSON.stringify({ message: "Merchant names left out", model: CATEGORY_MODEL, ...left, ...(logId === undefined ? {} : { logId }) }));
  }
  return read;
}

const merchantNameAnswerSchema = z.object({
  answers: z.record(z.string(), z.unknown()),
});

/**
 * Linkup, through the Web Search API: it keeps no data, and on the review set it helped about as
 * much as Exa and Parallel (docs/payee-categories.md).
 */
const SEARCH_PROVIDER = "linkup";
const SEARCH_RESULTS = 3;
const MAX_TITLE_LENGTH = 200;
const MAX_SNIPPET_LENGTH = 800;

const searchSchema = z.object({
  items: z.array(z.object({ title: z.string().default(""), description: z.string().default("") })),
});

/** Searches the web for a merchant's name through the gateway, billed to its credits. */
export async function searchWeb(ai: DecisionModel, query: string): Promise<WebResult[]> {
  const response = await ai.websearch({ gatewayId: ai.gatewayId, query, provider: SEARCH_PROVIDER, limit: SEARCH_RESULTS });
  await throwUnlessOk(response, "Web search");
  return searchSchema.parse(await response.json()).items
    .map(({ title, description }) => ({ title: squeeze(title, MAX_TITLE_LENGTH), description: squeeze(description, MAX_SNIPPET_LENGTH) }))
    .filter(({ title, description }) => title.length > 0 || description.length > 0);
}

/** The gateway refused the call: out of unified billing credit (402) or over its rate limit (429). */
export class GatewayRefused extends Error {
  override name = "GatewayRefused";
  constructor(readonly status: 402 | 429, detail: string) {
    // The body carries the gateway's error code and, for 402, the balance it saw (no secrets).
    super(`AI Gateway refused the call (${status}): ${detail.slice(0, 400)}`);
  }
}

/**
 * The owner just set a payee's category: tell the gateway whether the model had it right.
 * Feedback is for evaluation only, so a failure is logged and never fails the change.
 */
export async function sendCategoryFeedback<C extends string>(ai: DecisionModel | undefined, previous: PayeeCategory<C> | undefined, category: C): Promise<void> {
  if (ai === undefined || previous?.source !== "model" || previous.logId === undefined) return;
  const right = previous.category === category;
  try {
    await ai.gateway(ai.gatewayId).patchLog(previous.logId, { feedback: right ? 1 : -1, metadata: { ownerCategory: category } });
    console.log(JSON.stringify({ message: "Category feedback", right, modelCategory: previous.category, ownerCategory: category }));
  } catch (error) {
    console.warn(JSON.stringify({ message: "Category feedback failed", ...describeError(error) }));
  }
}

/** One model call through the gateway; its log id comes from its own response, safe under concurrency. */
async function runThroughGateway(
  ai: DecisionModel,
  model: string,
  input: unknown,
  metadata: Metadata,
): Promise<{ output: unknown; logId?: string }> {
  const response = await ai.run(model, input, { gateway: { id: ai.gatewayId, metadata }, returnRawResponse: true });
  await throwUnlessOk(response, "Workers AI");
  const body: unknown = await response.json();
  const output = typeof body === "object" && body !== null && "result" in body ? body.result : body;
  const logId = response.headers.get("cf-aig-log-id") ?? undefined;
  return logId === undefined ? { output } : { output, logId };
}

/**
 * A refusal (402 out of credit, 429 rate limited) stops the run; any other failure is the call's
 * own. The body carries the gateway's or the model's error code (no secrets), so it is kept.
 */
async function throwUnlessOk(response: Response, what: string): Promise<void> {
  if (response.status === 402 || response.status === 429) throw new GatewayRefused(response.status, await response.text());
  if (!response.ok) throw new Error(`${what} answered ${response.status}: ${(await response.text()).slice(0, 400)}`);
}

function round(value: number): number {
  return Math.round(value * 1000) / 1000;
}
