// The owner's own additions to single transactions (transaction_annotations): a note today.
// Never filled in by the Worker or a model on its own. A record is filed under its transaction's
// row key, which changes when a bank replaces the transaction (a pending payment booked under new
// fields, a corrected entry reference); the sync then carries the record over with
// matchAnnotations, and only when one transaction clearly is the same payment.
import { z } from "zod";
import { payeeOf, UNKNOWN_PAYEE_KEY } from "../analysis/payee";
import { exactDecimalAmountSchema, transactionDates, transactionStatusSchema, type Transaction } from "../finance";
import { differenceInDays } from "../lib/dates";
import { Money } from "../lib/money";

/**
 * What the owner can set on a transaction, as sealed. A record with none of them is deleted. A
 * field added here is checked when read, kept by fieldsOf and so carried with the record.
 */
const annotationFieldsSchema = z.object({
  note: z.string().min(1).optional(),
});
export type AnnotationFields = z.infer<typeof annotationFieldsSchema>;
const FIELD_NAMES = annotationFieldsSchema.keyof().options;

/** A change to a record: a field given as null is cleared, one left out stays as it was. */
export type AnnotationPatch = { [K in keyof AnnotationFields]?: AnnotationFields[K] | null };

/** A transaction as it was when last annotated or carried over, without its account ID (which changes on reconnect). */
export type AnnotatedTransaction = Omit<Transaction, "accountId">;

/** A stored record: the owner's fields, and the transaction they were set on. */
export interface Annotation extends AnnotationFields {
  transaction: AnnotatedTransaction;
  /** When the owner last changed it. */
  decidedAt: number;
}

/** What is sealed in a row: decidedAt is its own column. */
export type SealedAnnotation = Omit<Annotation, "decidedAt">;

// The transaction is checked only for the fields matching and finance_list_notes cannot do
// without: a record must survive a new field in Transaction.
export const sealedAnnotationSchema = annotationFieldsSchema.extend({
  transaction: z.looseObject({
    amount: exactDecimalAmountSchema,
    currency: z.string(),
    direction: z.enum(["credit", "debit"]),
    status: transactionStatusSchema,
  }),
});

/** The fields after a patch, or undefined when none is left (the record goes). */
export function patched(fields: AnnotationFields | undefined, patch: AnnotationPatch): AnnotationFields | undefined {
  const result: AnnotationFields = { ...fields };
  for (const [name, value] of Object.entries(patch) as Array<[keyof AnnotationFields, string | null | undefined]>) {
    if (value === undefined) continue;
    if (value === null || value === "") delete result[name];
    else result[name] = value;
  }
  return Object.keys(result).length === 0 ? undefined : result;
}

/** The fields of a record, without what only the store and the sync read. */
export function fieldsOf(annotation: AnnotationFields): AnnotationFields {
  return Object.fromEntries(FIELD_NAMES.flatMap((name) => annotation[name] === undefined ? [] : [[name, annotation[name]]]));
}

export function withoutAccount({ accountId: _accountId, ...transaction }: Transaction): AnnotatedTransaction {
  return transaction;
}

/** A record whose row this save leaves without a transaction. */
export interface LostAnnotation {
  rowKey: string;
  transaction: AnnotatedTransaction;
  /** Its row goes in this save. Unattached before it otherwise, so this read's new transactions are no likelier to be it. */
  lostNow: boolean;
}

/** A transaction of this read, with no record of its own. */
export interface AnnotationCandidate {
  rowKey: string;
  transaction: AnnotatedTransaction;
  /** First stored by this save: what replaces a lost transaction usually is. */
  isNew: boolean;
}

/** How far apart (in days) a transaction's dates and its replacement's may be: a card hold can take a week to book. */
const MAX_DAYS_APART = 10;
/** A pending transaction can book at a different amount (a tip, fuel, a conversion): up to this share of the larger one. */
const HOLD_AMOUNT_TOLERANCE = 0.2;

interface Tier {
  /** Only transactions this save stored first: an older one would have matched before. */
  onlyNew: boolean;
  /** Only for a record set on a pending transaction. */
  pendingOnly: boolean;
  matches(lost: AnnotatedTransaction, candidate: AnnotatedTransaction): boolean;
}

// Most exact first. A tier with several matches ends the search: a looser tier would only guess.
const TIERS: readonly Tier[] = [
  { onlyNew: false, pendingOnly: false, matches: (lost, candidate) => sameAmount(lost, candidate) && samePayee(lost, candidate) },
  { onlyNew: true, pendingOnly: false, matches: sameAmount },
  { onlyNew: true, pendingOnly: true, matches: (lost, candidate) => samePayee(lost, candidate) && closeAmount(lost, candidate) },
];

/**
 * Where each lost record goes: its row key and the row key of the one transaction that is the
 * same payment, most exact match first. A tier that matches several transactions ends the
 * search: the record goes to the one new transaction among them if it lost its row in this save
 * and exactly one is new, else nowhere. A transaction that would go to two records goes to neither. Records that find nothing stay where they are, unattached.
 */
export function matchAnnotations(lost: readonly LostAnnotation[], candidates: readonly AnnotationCandidate[]): Map<string, string> {
  const choices = new Map<string, string>();
  const wanted = new Map<string, number>();
  for (const record of lost) {
    const choice = matchOne(record, candidates);
    if (choice === undefined) continue;
    choices.set(record.rowKey, choice);
    wanted.set(choice, (wanted.get(choice) ?? 0) + 1);
  }
  return new Map([...choices].filter(([, choice]) => wanted.get(choice) === 1));
}

function matchOne({ transaction: lost, lostNow }: LostAnnotation, candidates: readonly AnnotationCandidate[]): string | undefined {
  const near = candidates.filter(({ transaction, isNew }) =>
    transaction.currency === lost.currency && transaction.direction === lost.direction && datesClose(lost, transaction) &&
    (isNew || storedCouldBe(lost, transaction)));
  for (const tier of TIERS) {
    if (tier.pendingOnly && lost.status !== "pending") continue;
    const matched = near.filter((candidate) => (!tier.onlyNew || candidate.isNew) && tier.matches(lost, candidate.transaction));
    if (matched.length === 0) continue;
    if (matched.length === 1) return matched[0]!.rowKey;
    const fresh = lostNow ? matched.filter((candidate) => candidate.isNew) : [];
    return fresh.length === 1 ? fresh[0]!.rowKey : undefined;
  }
  return undefined;
}

function sameAmount(left: AnnotatedTransaction, right: AnnotatedTransaction): boolean {
  return new Money(left.amount).eq(right.amount);
}

function closeAmount(left: AnnotatedTransaction, right: AnnotatedTransaction): boolean {
  const [a, b] = [new Money(left.amount), new Money(right.amount)];
  return a.minus(b).abs().lte(Money.max(a, b).times(HOLD_AMOUNT_TOLERANCE));
}

function samePayee(left: AnnotatedTransaction, right: AnnotatedTransaction): boolean {
  const key = payeeOf(left).key;
  return key !== UNKNOWN_PAYEE_KEY && key === payeeOf(right).key;
}

/**
 * Whether a transaction stored before this save can be the one that replaced `lost`, should
 * nothing new fit. A pending payment books on or after its own date, and a corrected entry keeps
 * its dates: a stored one dated wholly before a pending one, or on none of a booked one's days
 * (the same dinner last week, yesterday's coffee), is another payment.
 */
function storedCouldBe(lost: AnnotatedTransaction, stored: AnnotatedTransaction): boolean {
  if (lost.status === "pending") return !datedBefore(stored, lost);
  const days = new Set(transactionDates(lost));
  return transactionDates(stored).some((date) => days.has(date));
}

/** Every date of `left` before every date of `right`. An undated transaction is never before another. */
function datedBefore(left: AnnotatedTransaction, right: AnnotatedTransaction): boolean {
  const latest = transactionDates(left).at(-1);
  const earliest = transactionDates(right)[0];
  return latest !== undefined && earliest !== undefined && latest < earliest;
}

/** Some date of one within MAX_DAYS_APART of some date of the other. An undated transaction matches nothing. */
function datesClose(left: AnnotatedTransaction, right: AnnotatedTransaction): boolean {
  const ours = transactionDates(left);
  const theirs = transactionDates(right);
  return ours.some((date) => theirs.some((other) => Math.abs(differenceInDays(date, other)) <= MAX_DAYS_APART));
}
