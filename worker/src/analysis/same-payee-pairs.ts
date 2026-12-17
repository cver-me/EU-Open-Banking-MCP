// One merchant under several payee names (docs/payee-categories.md). Card terminals cut names
// short and add a town or street ("GO-MOBILE.IT - RICARIC MILANO"), and banks write the same
// merchant differently ("Go-mobile.it - Ricarica"). The rules below only find pairs that may be
// one payee; the Workers AI decision model or the owner decides, and the decision is stored, so
// it applies whatever range is read.
import { z } from "zod";
import { groupBy, sameItems } from "../lib/collections";
import { nameWords, payeeKey, UNKNOWN_PAYEE_KEY, type Payee } from "./payee";
import { applies, chainFrom, type SamePayee } from "./same-payees";
import { withPossessiveJoined } from "./wording";

/** Words a name may have after the other's: a town, a street, a branch. */
const MAX_EXTRA_WORDS = 3;
/** A cut word shorter than this says too little ("s" would match every word starting with s). */
const MIN_CUT_WORD = 2;
/** Bump when the question or the model changes: every pair still found is asked again, merged ones included. */
export const SAME_PAYEE_VERSION = 1;
/** Bump when the merchant-name question or the model changes: every card payee is then read again. */
export const MERCHANT_NAME_VERSION = 1;
/** Words a merchant name may lose at its end: a town of up to three words ("Playa Grande", "New York"). */
export const MAX_PLACE_WORDS = 3;

/**
 * The business name in a card payee's name, without the town or country the card network put
 * after it ("Wise" in "Wise Bruxelles"), as the model read it. Used only to find pairs to ask
 * about: payee keys stay as the bank wrote them. `confidence` is the model's probability for
 * this cut; `logId` the AI Gateway log of the call.
 */
export const merchantNameSchema = z.object({
  payeeKey: z.string(), payee: z.string(), merchant: z.string(), confidence: z.number().min(0).max(1), version: z.number(),
  logId: z.string().exactOptional(), decidedAt: z.number(),
});
export type MerchantName = z.infer<typeof merchantNameSchema>;

/** Card payees the model should read a merchant name from: two words at least, not read under this question. */
export function merchantNamesDue(cardPayees: Iterable<Payee>, stored: ReadonlyMap<string, MerchantName>): Payee[] {
  return [...cardPayees].filter(({ key, name }) =>
    key !== UNKNOWN_PAYEE_KEY && nameWords(name).length >= 2 && stored.get(key)?.version !== MERCHANT_NAME_VERSION);
}

/** True when the decisions from `from` lead to `to` through one of the owner's own. */
function leadsThroughOwner(from: string, to: string, decisions: ReadonlyMap<string, SamePayee>): boolean {
  if (from === to) return false;
  let byOwner = false;
  for (const entry of chainFrom(from, decisions)) {
    byOwner ||= entry.source === "you";
    if (entry.sameAsKey === to) return byOwner;
  }
  return false;
}

/** What, besides the payee keys, decides which pairs may be one payee. */
export interface CandidateFacts {
  /** Payee key to its merchant name as read ("Wise" for "wise bruxelles"); a payee without one counts as its own name. */
  merchants?: ReadonlyMap<string, string>;
  /** Transactions per payee key: the busiest name of a merchant is what the others count under. */
  transactions?: ReadonlyMap<string, number>;
  /**
   * When given, only pairs where either payee was paid by card: cut-short names and appended
   * towns come from card terminals, while people are paid by transfer, under names that may
   * share a first name.
   */
  cardPayees?: ReadonlySet<string>;
}

/** What samePayeesDue needs: card payees always, so a forgotten set never asks about people paid by transfer. */
export type DueFacts = Omit<CandidateFacts, "transactions" | "cardPayees"> & { cardPayees: ReadonlySet<string> };

/**
 * Pairs that may be one payee, keyed by the payee; the value is the payee it may be.
 *
 * - **By name:** the most specific other payee whose name it starts with, its last word possibly
 *   cut short ("ricaric" for "ricarica"), with at most MAX_EXTRA_WORDS words after, or whose
 *   name is the same once compared (nameToMatch: "sainsbury s", "sainsburys").
 * - **By merchant name**, for a payee in no pair by name (either side): the payee whose merchant
 *   name is the same or one its own starts with, as above ("Tollco Nordia" for "Tollco Citta Sud",
 *   both "tollco"). Of several, the one that ranks first, and only one that ranks before the
 *   payee itself: a payee whose merchant name was read as its whole name first, then the
 *   busiest (Clef is surer against the payee it knows most about), then the shortest key. A
 *   payee whose whole name is its merchant name is never paired this way: it is what the others
 *   count under. So pairs never go round in a loop: by name they lead to shorter names, by
 *   merchant name to a payee that ranks first, and never back into a pair by name.
 */
export function samePayeeCandidates(
  keys: Iterable<string>,
  { merchants: merchantNames = new Map(), transactions = new Map(), cardPayees }: CandidateFacts = {},
): Map<string, string> {
  const all = [...new Set(keys)].filter((key) => key !== UNKNOWN_PAYEE_KEY);
  // Merchant names as payee keys, so they compare with payee names.
  const merchants = new Map([...merchantNames].flatMap(([key, name]) => {
    const merchant = merchantKey(name);
    return merchant === undefined ? [] : [[key, merchant] as const];
  }));
  const merchantOf = (key: string) => merchants.get(key) ?? key;
  const words = new Map(all.map((key) => [key, nameToMatch(key)]));
  const merchantWords = new Map(all.map((key) => [key, nameToMatch(merchantOf(key))]));
  const ranksBefore = (left: string, right: string): boolean => {
    const leftOwn = merchants.get(left) === left;
    if (leftOwn !== (merchants.get(right) === right)) return leftOwn;
    const [leftCount, rightCount] = [transactions.get(left) ?? 0, transactions.get(right) ?? 0];
    if (leftCount !== rightCount) return leftCount > rightCount;
    if (left.length !== right.length) return left.length < right.length;
    return left < right;
  };
  // Every pair shares its first word (a cut word is never the first), so each payee is compared
  // only with the payees whose first word is its own.
  const byFirstWord = (wordsOf: ReadonlyMap<string, readonly string[]>) => groupBy(all, (key) => wordsOf.get(key)![0]!);
  /** The other payee in `pool` that `fits`, the best by `better`. */
  const bestFor = (
    payee: string,
    pool: readonly string[],
    fits: (other: string) => boolean,
    better: (left: string, right: string) => boolean,
  ) => {
    let best: string | undefined;
    for (const other of pool) {
      if (other === payee || (cardPayees !== undefined && !cardPayees.has(payee) && !cardPayees.has(other)) || !fits(other)) continue;
      if (best === undefined || better(other, best)) best = other;
    }
    return best;
  };

  const candidates = new Map<string, string>();
  const nameGroups = byFirstWord(words);
  for (const payee of all) {
    const best = bestFor(payee, nameGroups.get(words.get(payee)![0]!)!, (other) => sameName(payee, other, words) || startsWithName(words.get(payee)!, words.get(other)!),
      (left, right) => left.length > right.length);
    if (best !== undefined) candidates.set(payee, best);
  }
  // Pairs by name come first; a payee in one, either side, is not paired again by merchant name.
  const byName = new Set([...candidates.keys(), ...candidates.values()]);
  const merchantGroups = byFirstWord(merchantWords);
  for (const payee of all) {
    if (byName.has(payee) || merchants.get(payee) === payee) continue;
    const best = bestFor(payee, merchantGroups.get(merchantWords.get(payee)![0]!)!, (other) => !ranksBefore(payee, other) &&
      (sameItems(merchantWords.get(payee)!, merchantWords.get(other)!) || startsWithName(merchantWords.get(payee)!, merchantWords.get(other)!)), ranksBefore);
    if (best !== undefined) candidates.set(payee, best);
  }
  return candidates;
}

/** The key of a merchant name, or undefined when it is not a usable one. */
function merchantKey(merchant: string): string | undefined {
  const key = payeeKey(merchant);
  return key === "" || key === UNKNOWN_PAYEE_KEY ? undefined : key;
}

/**
 * What the model should be asked, busiest payee first: pairs never decided, decided under an
 * older question, or decided about another payee than the payee's candidate now. The owner's
 * own answers are never redone.
 *
 * `facts` as for samePayeeCandidates, transactions aside (`transactionsByPayee`); cardPayees is required.
 *
 * Never asked: a pair the owner's decisions already make the other way round (the owner says
 * A is B; the model is not asked whether B is A).
 *
 * `stale`: model decisions to forget, of payees that others now count under (the busiest of a
 * merchant's names can change) and that have no candidate of their own, or that loop back
 * through the owner's decisions: kept, the two would each count as the other.
 */
export function samePayeesDue(
  transactionsByPayee: ReadonlyMap<string, number>,
  stored: ReadonlyMap<string, SamePayee>,
  facts: DueFacts,
): { due: Array<{ payeeKey: string; sameAsKey: string }>; stale: string[] } {
  const candidates = samePayeeCandidates(transactionsByPayee.keys(), { ...facts, transactions: transactionsByPayee });
  const due = [...candidates]
    .filter(([key, candidate]) => {
      const entry = stored.get(key);
      if (leadsThroughOwner(candidate, key, stored)) return false;
      if (entry === undefined) return true;
      if (entry.source === "you") return false;
      return entry.version !== SAME_PAYEE_VERSION || entry.sameAsKey !== candidate;
    })
    .sort(([left], [right]) => transactionsByPayee.get(right)! - transactionsByPayee.get(left)!)
    .map(([payeeKey, sameAsKey]) => ({ payeeKey, sameAsKey }));
  const replaced = [...new Set(candidates.values())]
    .filter((key) => !candidates.has(key) && stored.get(key)?.source === "model");
  const reversed = [...stored.values()]
    .filter((entry) => entry.source === "model" && applies(entry) && leadsThroughOwner(entry.sameAsKey, entry.payeeKey, stored))
    .map(({ payeeKey }) => payeeKey);
  return { due, stale: [...new Set([...replaced, ...reversed])] };
}

/**
 * A payee key's words as names are compared: with a possessive s joined back on, as banks
 * write "Sainsbury's" with or without it ("sainsbury s" is "sainsburys"). Only for finding
 * pairs: payee keys stay as they are, so no stored decision changes key.
 */
export function nameToMatch(key: string): string[] {
  return withPossessiveJoined(key.split(" "));
}

/**
 * Two keys for one name as compared ("sainsbury s", "sainsburys"): the longer key counts as
 * the shorter, so the pair has one direction and never loops.
 */
function sameName(payee: string, other: string, words: ReadonlyMap<string, readonly string[]>): boolean {
  return sameItems(words.get(payee)!, words.get(other)!) &&
    (other.length < payee.length || (other.length === payee.length && other < payee));
}

function startsWithName(words: readonly string[], name: readonly string[]): boolean {
  if (name.length > words.length || words.length - name.length > MAX_EXTRA_WORDS) return false;
  const last = name.length - 1;
  for (let index = 0; index < last; index += 1) if (words[index] !== name[index]) return false;
  const word = words[last]!;
  const full = name[last]!;
  if (word === full) return words.length > name.length;
  // Cut short: "ricaric" for "ricarica". Terminals cut the end of a name, never its first word
  // ("bar" is not "Barolino" cut short).
  return last > 0 && word.length >= MIN_CUT_WORD && full.startsWith(word);
}
