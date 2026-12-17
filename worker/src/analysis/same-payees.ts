// Which payee a name counts under, from the stored same-payee decisions (docs/payee-categories.md).
// The decisions come from the Workers AI decision model or the owner (same-payee-pairs.ts finds
// what to ask); this module only reads them, the same way for every tool and range.
import { z } from "zod";
import { appendTo } from "../lib/collections";
import type { Payee } from "./payee";

/**
 * A model "same" below this probability (both orders averaged) does not apply. Set from the eval
 * on 32 real pairs (docs/payee-categories.md): right merges scored 0.67 to 0.99; the closest pair
 * kept apart, Wise (a top-up the owner counts as the same), 0.45.
 */
export const SAME_PAYEE_THRESHOLD = 0.6;
interface StoredSamePayee {
  /** The payee this decision is about. */
  payeeKey: string;
  payee: string;
  /**
   * The payee it may be the same as. Empty only in an owner's "keep apart" with nothing to
   * keep apart from (same: false): the payee is its own, whatever the model later finds.
   */
  sameAsKey: string;
  sameAs: string;
  same: boolean;
  decidedAt: number;
}

/** The owner's own answer: always applies, and is never decided again. */
export interface OwnerSamePayee extends StoredSamePayee {
  source: "you";
}

/** The model's answer: applies once confident enough. */
export interface ModelSamePayee extends StoredSamePayee {
  source: "model";
  /** The model's probability that the two are one, 0 to 1. */
  confidence: number;
  version: number;
  /** The AI Gateway log of the model's answer. */
  logId?: string;
}

/** What is stored per payee (sealed). */
export type SamePayee = OwnerSamePayee | ModelSamePayee;

const storedShape = {
  payeeKey: z.string(), payee: z.string(), sameAsKey: z.string(), sameAs: z.string(), same: z.boolean(), decidedAt: z.number(),
};

/**
 * A stored row as read back: checked, because rows outlive the code that wrote them. Never about
 * itself, and an empty sameAsKey only on an owner's "keep apart".
 */
export const samePayeeSchema = z.discriminatedUnion("source", [
  z.object({ ...storedShape, source: z.literal("you") }),
  z.object({ ...storedShape, source: z.literal("model"), confidence: z.number().min(0).max(1), version: z.number(), logId: z.string().exactOptional() }),
]).refine(
  (entry) => entry.sameAsKey !== entry.payeeKey && (entry.sameAsKey !== "" || (entry.source === "you" && !entry.same)),
  "a decision is about two payees; only an owner's keep-apart may name none",
) satisfies z.ZodType<SamePayee>;

/** True when the decision says the two are one payee and is sure enough to apply. */
export function applies(entry: SamePayee | undefined): entry is SamePayee & { same: true } {
  if (entry === undefined || !entry.same) return false;
  return entry.source === "you" || entry.confidence >= SAME_PAYEE_THRESHOLD;
}

/** The applying decisions followed from `key`, in order, until one does not apply or a payee repeats. */
export function* chainFrom(key: string, decisions: ReadonlyMap<string, SamePayee>): Generator<SamePayee> {
  const seen = new Set<string>();
  for (let current = key; !seen.has(current);) {
    seen.add(current);
    const entry = decisions.get(current);
    if (!applies(entry)) return;
    yield entry;
    current = entry.sameAsKey;
  }
}

/**
 * The stored same-payee decisions, read: which payee each name counts under and which names count
 * under each payee. Chains are followed to their end (A is B, B is C: A counts as C), decisions
 * too unsure to apply are ignored, and loops never hang: every payee in a loop counts under the
 * same one. Built once per read and cheap to build; answers are worked out on first use.
 */
export class SamePayees {
  private readonly heads = new Map<string, Payee | undefined>();
  private aliases: Map<string, SamePayee[]> | undefined;

  constructor(readonly decisions: ReadonlyMap<string, SamePayee> = new Map()) {}

  /** The payee `payee` counts under: itself unless a decision that applies makes it another. */
  resolve(payee: Payee): Payee {
    if (!this.heads.has(payee.key)) this.heads.set(payee.key, this.walk(payee));
    return this.heads.get(payee.key) ?? payee;
  }

  /** The key of the payee `key` counts under. */
  headOf(key: string): string {
    return this.resolve({ key, name: "" }).key;
  }

  /**
   * True when `key` counts under another payee. Not the same as its own decision applying: in a
   * loop (the owner says A is B, the model B is A), B's decision applies, but B is where both count.
   */
  isMerged(key: string): boolean {
    return this.headOf(key) !== key;
  }

  /** The decisions of the names that count under `head` in the end, through chains. */
  aliasesOf(head: string): readonly SamePayee[] {
    this.aliases ??= this.groupAliases();
    return this.aliases.get(head) ?? [];
  }

  /** True when following the decisions from `key` comes back to it. */
  loopsBack(key: string): boolean {
    for (const entry of chainFrom(key, this.decisions)) if (entry.sameAsKey === key) return true;
    return false;
  }

  /** These decisions with `decision` in place of the payee's own: to check it before it is saved. */
  with(decision: SamePayee): SamePayees {
    return new SamePayees(new Map(this.decisions).set(decision.payeeKey, decision));
  }

  /** The head, or undefined when the payee is no other. */
  private walk(payee: Payee): Payee | undefined {
    const path = [payee];
    for (;;) {
      const current = path.at(-1)!;
      const entry = this.decisions.get(current.key);
      if (!applies(entry)) return current === payee ? undefined : current;
      const loopStart = path.findIndex(({ key }) => key === entry.sameAsKey);
      if (loopStart >= 0) {
        const head = this.loopHead(path.slice(loopStart));
        return head.key === payee.key ? undefined : head;
      }
      path.push({ key: entry.sameAsKey, name: entry.sameAs });
    }
  }

  /**
   * Where a loop of decisions counts. The owner's decisions are kept: when the loop has one, it is
   * broken at a decision of the model's (the owner says A is B, the model B is A: B). Otherwise,
   * or among several, the smallest key.
   */
  private loopHead(loop: readonly Payee[]): Payee {
    const byOwner = loop.some(({ key }) => this.decisions.get(key)?.source === "you");
    const byModel = byOwner ? loop.filter(({ key }) => this.decisions.get(key)?.source === "model") : [];
    return (byModel.length > 0 ? byModel : loop).reduce((smallest, next) => (next.key < smallest.key ? next : smallest));
  }

  /** In a loop of decisions, the payee it counts under is not its own alias. */
  private groupAliases(): Map<string, SamePayee[]> {
    const aliases = new Map<string, SamePayee[]>();
    for (const entry of this.decisions.values()) {
      if (!applies(entry)) continue;
      const head = this.headOf(entry.payeeKey);
      if (head !== entry.payeeKey) appendTo(aliases, head, entry);
    }
    return aliases;
  }
}
