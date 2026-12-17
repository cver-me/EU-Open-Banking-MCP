import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { Transaction } from "../src/finance";
import { matchAnnotations, patched, withoutAccount, type AnnotatedTransaction, type AnnotationCandidate } from "../src/store/annotations";
import { openStore } from "./support/worker";

const TODAY = "2026-11-28";
const NOW = Date.parse("2026-11-28T06:00:00Z");
const window = { dateFrom: "2026-11-01", dateTo: TODAY };

let accountCounter = 0;
const freshAccount = () => `annotated-${Date.now()}-${(accountCounter += 1)}`;
const db = () => env.FINANCE_DB as unknown as D1Database;

const tx = (accountId: string, fields: Partial<Transaction> = {}): Transaction => ({
  accountId,
  amount: "84.00",
  currency: "EUR",
  direction: "debit",
  status: "booked",
  transactionDate: "2026-11-20",
  counterparty: "Trattoria Da Mario",
  ...fields,
});

const annotated = (fields: Partial<Transaction> = {}): AnnotatedTransaction => withoutAccount(tx("x", fields));

/** The row key of the one stored transaction of the account that `pick` selects. */
async function keyOf(accountId: string, pick: (transaction: Transaction) => boolean = () => true): Promise<string> {
  const rows = (await openStore().read(accountId, { dateFrom: "2026-01-01", dateTo: TODAY })).filter(({ transaction }) => pick(transaction));
  expect(rows).toHaveLength(1);
  return rows[0]!.rowKey;
}

/** The account's notes, by the transaction they are on, and its unattached ones. */
async function notes(accountId: string): Promise<{ attached: Record<string, string>; unattached: string[] }> {
  await openStore().saveDirectory({
    accounts: [{ provider: "enable_banking", storageId: accountId, account: { accountId, institution: "Bank A", country: "IT", currency: "EUR", cashAccountType: "current" } }],
    connections: [],
    savedAt: NOW,
  });
  const view = await openStore().view({ transactions: true, annotations: true });
  const attached: Record<string, string> = {};
  for (const transaction of view.transactions.get(accountId) ?? []) {
    const note = view.annotations!.get(view.rowKeys.get(transaction)!)?.note;
    if (note !== undefined) attached[`${transaction.counterparty}/${transaction.amount}/${transaction.status}`] = note;
  }
  return { attached, unattached: view.unattachedAnnotations!.map(({ annotation }) => annotation.note ?? "") };
}

describe("patched", () => {
  it("sets, keeps and clears fields, and leaves nothing when none is left", () => {
    expect(patched(undefined, { note: "dinner" })).toEqual({ note: "dinner" });
    expect(patched({ note: "dinner" }, {})).toEqual({ note: "dinner" });
    expect(patched({ note: "dinner" }, { note: null })).toBeUndefined();
    expect(patched({ note: "dinner" }, { note: "" })).toBeUndefined();
  });
});

describe("matchAnnotations", () => {
  const candidate = (rowKey: string, fields: Partial<Transaction>, isNew = true): AnnotationCandidate =>
    ({ rowKey, transaction: annotated(fields), isNew });

  it("finds a booked payment by amount and payee, preferring the one new transaction", () => {
    const lost = [{ rowKey: "old", transaction: annotated({ status: "pending" }), lostNow: true }];
    expect(matchAnnotations(lost, [candidate("booked", { bookingDate: "2026-11-22" })])).toEqual(new Map([["old", "booked"]]));
    // The same dinner last week, already stored, is not it.
    const both = [candidate("last-week", { transactionDate: "2026-11-14" }, false), candidate("booked", { bookingDate: "2026-11-22" })];
    expect(matchAnnotations(lost, both)).toEqual(new Map([["old", "booked"]]));
    // Unattached since an earlier save: arriving now makes the new one no likelier.
    const sameWeek = [candidate("next-day", { transactionDate: "2026-11-21" }, false), candidate("booked", { bookingDate: "2026-11-22" })];
    expect(matchAnnotations([{ ...lost[0]!, lostNow: false }], sameWeek)).toEqual(new Map());
  });

  it("never moves a pending note to a stored payment dated before it, even the only one that fits", () => {
    // The hold dropped off before its booked version arrived: last week's dinner is not it.
    const lost = [{ rowKey: "old", transaction: annotated({ status: "pending" }), lostNow: true }];
    expect(matchAnnotations(lost, [candidate("last-week", { transactionDate: "2026-11-14" }, false)])).toEqual(new Map());
    expect(matchAnnotations([{ ...lost[0]!, lostNow: false }], [candidate("last-week", { transactionDate: "2026-11-14" }, false)])).toEqual(new Map());
    // A booked version stored while the hold was still listed is dated on or after it, and still found.
    expect(matchAnnotations(lost, [candidate("booked", { bookingDate: "2026-11-22" }, false)])).toEqual(new Map([["old", "booked"]]));
  });

  it("never moves a booked note to a stored payment on none of its days, even the only one that fits", () => {
    // The bank dropped the entry and nothing replaced it: yesterday's same dinner is not it.
    const lost = [{ rowKey: "old", transaction: annotated(), lostNow: true }];
    expect(matchAnnotations(lost, [candidate("yesterday", { transactionDate: "2026-11-19" }, false)])).toEqual(new Map());
    expect(matchAnnotations([{ ...lost[0]!, lostNow: false }], [candidate("yesterday", { transactionDate: "2026-11-19" }, false)])).toEqual(new Map());
    // A corrected entry stored earlier keeps the day, and is still found.
    expect(matchAnnotations(lost, [candidate("corrected", { bookingDate: "2026-11-21" }, false)])).toEqual(new Map([["old", "corrected"]]));
  });

  it("matches nothing when two new transactions fit equally", () => {
    const lost = [{ rowKey: "old", transaction: annotated(), lostNow: true }];
    expect(matchAnnotations(lost, [candidate("a", {}), candidate("b", { transactionDate: "2026-11-21" })])).toEqual(new Map());
  });

  it("never matches across currency or direction, nor dates more than ten days apart", () => {
    const lost = [{ rowKey: "old", transaction: annotated(), lostNow: true }];
    expect(matchAnnotations(lost, [
      candidate("usd", { currency: "USD" }),
      candidate("credit", { direction: "credit" }),
      candidate("later", { transactionDate: "2026-12-05" }),
    ])).toEqual(new Map());
  });

  it("moves a corrected payment whose payee wording changed only to a new transaction of the same amount", () => {
    const lost = [{ rowKey: "old", transaction: annotated({ counterparty: "PAYPAL *TRATTORIA" }), lostNow: true }];
    expect(matchAnnotations(lost, [candidate("new", {})])).toEqual(new Map([["old", "new"]]));
    expect(matchAnnotations(lost, [candidate("stored", {}, false)])).toEqual(new Map());
  });

  it("lets a pending hold book at a close amount with the same payee, and only a pending one", () => {
    const hold = [{ rowKey: "old", transaction: annotated({ status: "pending", amount: "80.00" }), lostNow: true }];
    expect(matchAnnotations(hold, [candidate("tip", { amount: "92.00" })])).toEqual(new Map([["old", "tip"]]));
    expect(matchAnnotations(hold, [candidate("far", { amount: "120.00" })])).toEqual(new Map());
    const booked = [{ rowKey: "old", transaction: annotated({ amount: "80.00" }), lostNow: true }];
    expect(matchAnnotations(booked, [candidate("tip", { amount: "92.00" })])).toEqual(new Map());
  });

  it("prefers the same payee to a new payment of the same amount from another one", () => {
    const lost = [{ rowKey: "old", transaction: annotated({ status: "pending" }), lostNow: true }];
    expect(matchAnnotations(lost, [candidate("other", { counterparty: "Esselunga" }), candidate("same", { bookingDate: "2026-11-22" })]))
      .toEqual(new Map([["old", "same"]]));
  });

  it("never takes two transactions without a payee for the same payee", () => {
    const lost = [{ rowKey: "old", transaction: annotated({ counterparty: undefined }), lostNow: true }];
    expect(matchAnnotations(lost, [candidate("stored", { counterparty: undefined }, false)])).toEqual(new Map());
  });

  it("gives a transaction two records want to neither", () => {
    const lost = [{ rowKey: "one", transaction: annotated(), lostNow: true }, { rowKey: "two", transaction: annotated(), lostNow: true }];
    expect(matchAnnotations(lost, [candidate("only", {})])).toEqual(new Map());
  });
});

describe("TransactionStore annotations", () => {
  it("seals the note, and saves, changes and clears it", async () => {
    const accountId = freshAccount();
    await openStore().save(accountId, window, [tx(accountId, { reference: "R1" })], { complete: true, now: NOW });
    const rowKey = await keyOf(accountId);
    expect(await openStore().saveAnnotation(accountId, rowKey, { note: "Marco's birthday, he owes me 42" }, NOW))
      .toMatchObject({ found: true, annotation: { note: "Marco's birthday, he owes me 42", decidedAt: NOW } });
    const raw = JSON.stringify((await db().prepare("SELECT * FROM transaction_annotations WHERE row_key = ?").bind(rowKey).all()).results);
    expect(raw).not.toContain("Marco");
    expect(raw).not.toContain("84.00");
    expect(raw).not.toContain(accountId);

    await openStore().saveAnnotation(accountId, rowKey, { note: "Paid back" }, NOW + 1);
    expect((await notes(accountId)).attached).toEqual({ "Trattoria Da Mario/84.00/booked": "Paid back" });
    expect(await openStore().saveAnnotation(accountId, rowKey, { note: null }, NOW + 2)).toEqual({ found: true, annotation: undefined });
    expect(await notes(accountId)).toEqual({ attached: {}, unattached: [] });
  });

  it("finds no transaction under an unknown key or another account's", async () => {
    const [accountId, other] = [freshAccount(), freshAccount()];
    await openStore().save(accountId, window, [tx(accountId)], { complete: true, now: NOW });
    expect(await openStore().saveAnnotation(accountId, "no-such-key", { note: "x" }, NOW)).toEqual({ found: false });
    expect(await openStore().saveAnnotation(other, await keyOf(accountId), { note: "x" }, NOW)).toEqual({ found: false });
  });

  it("finds a transaction, or the record kept for one, by the start of its key, and refuses one two keys share", async () => {
    const [accountId, other] = [freshAccount(), freshAccount()];
    await openStore().save(accountId, window, [tx(accountId, { status: "pending" })], { complete: true, now: NOW });
    const rowKey = await keyOf(accountId);
    const id = rowKey.slice(0, 16);
    expect(await openStore().findRow(id, [other, accountId])).toEqual({ storageId: accountId, rowKey });
    expect(await openStore().findRow(id, [other])).toBeUndefined();
    // Gone from the bank, its note still answers to the id.
    await openStore().saveAnnotation(accountId, rowKey, { note: "Gone" }, NOW);
    await openStore().save(accountId, window, [], { complete: true, now: NOW + 1 });
    expect(await openStore().findRow(id, [accountId])).toEqual({ storageId: accountId, rowKey });
    // A second key with the same start: the id names neither, the whole key still one.
    const { results: [record] } = await db().prepare("SELECT account_id, sealed FROM transaction_annotations WHERE row_key = ?").bind(rowKey).all<{ account_id: string; sealed: string }>();
    await db().prepare("INSERT INTO transaction_annotations (account_id, row_key, sealed, decided_at) VALUES (?, ?, ?, ?)")
      .bind(record!.account_id, `${id}${"A".repeat(27)}`, record!.sealed, NOW).run();
    expect(await openStore().findRow(id, [accountId])).toBeUndefined();
    expect(await openStore().findRow(rowKey, [accountId])).toEqual({ storageId: accountId, rowKey });
  });

  it("keeps a note while the bank keeps returning its transaction, pending included", async () => {
    const accountId = freshAccount();
    const pending = tx(accountId, { status: "pending" });
    await openStore().save(accountId, window, [pending], { complete: true, now: NOW });
    await openStore().saveAnnotation(accountId, await keyOf(accountId), { note: "Team dinner" }, NOW);
    await openStore().save(accountId, window, [pending], { complete: true, now: NOW + 1 });
    expect((await notes(accountId)).attached).toEqual({ "Trattoria Da Mario/84.00/pending": "Team dinner" });
  });

  it("carries a note from a pending payment to its booked version under new fields", async () => {
    const accountId = freshAccount();
    const lastWeek = tx(accountId, { reference: "W", transactionDate: "2026-11-13", bookingDate: "2026-11-14" });
    await openStore().save(accountId, window, [lastWeek, tx(accountId, { status: "pending", amount: "80.00" })], { complete: true, now: NOW });
    await openStore().saveAnnotation(accountId, await keyOf(accountId, ({ status }) => status === "pending"), { note: "Team dinner" }, NOW);
    // Booked with the tip added: no reference, so new fields and a new key.
    await openStore().save(accountId, window, [lastWeek, tx(accountId, { bookingDate: "2026-11-22", amount: "92.00" })], { complete: true, now: NOW + 1 });
    expect(await notes(accountId)).toEqual({ attached: { "Trattoria Da Mario/92.00/booked": "Team dinner" }, unattached: [] });
  });

  it("carries a note to a booked payment the bank corrected under a new reference", async () => {
    const accountId = freshAccount();
    await openStore().save(accountId, window, [tx(accountId, { reference: "gen-1" })], { complete: true, now: NOW });
    await openStore().saveAnnotation(accountId, await keyOf(accountId), { note: "Weekend trip" }, NOW);
    const corrected = tx(accountId, { reference: "gen-2", bookingDate: "2026-11-21" });
    await openStore().save(accountId, window, [corrected], { complete: true, now: NOW + 1, replaceBookedFrom: window.dateFrom });
    expect(await notes(accountId)).toEqual({ attached: { "Trattoria Da Mario/84.00/booked": "Weekend trip" }, unattached: [] });
  });

  it("keeps a note unattached when its replacement is unclear, and attaches it once only one fits", async () => {
    const accountId = freshAccount();
    await openStore().save(accountId, window, [tx(accountId, { status: "pending" })], { complete: true, now: NOW });
    await openStore().saveAnnotation(accountId, await keyOf(accountId), { note: "Which one?" }, NOW);
    // The hold drops and nothing replaces it yet.
    await openStore().save(accountId, window, [], { complete: true, now: NOW + 1 });
    expect(await notes(accountId)).toEqual({ attached: {}, unattached: ["Which one?"] });
    // Two new payments fit equally: still unattached, never a guess.
    await openStore().save(accountId, window, [tx(accountId, { reference: "A" }), tx(accountId, { reference: "B" })], { complete: true, now: NOW + 2 });
    expect(await notes(accountId)).toEqual({ attached: {}, unattached: ["Which one?"] });
    // A third one fitting as well is no likelier to be it for arriving later.
    const third = tx(accountId, { reference: "C", transactionDate: "2026-11-21" });
    await openStore().save(accountId, window, [tx(accountId, { reference: "A" }), tx(accountId, { reference: "B" }), third], { complete: true, now: NOW + 3 });
    expect(await notes(accountId)).toEqual({ attached: {}, unattached: ["Which one?"] });
  });

  it("re-attaches an unattached note when the next read brings its booked version", async () => {
    const accountId = freshAccount();
    await openStore().save(accountId, window, [tx(accountId, { status: "pending" })], { complete: true, now: NOW });
    await openStore().saveAnnotation(accountId, await keyOf(accountId), { note: "Team dinner" }, NOW);
    await openStore().save(accountId, window, [], { complete: true, now: NOW + 1 });
    await openStore().save(accountId, window, [tx(accountId, { bookingDate: "2026-11-23" })], { complete: true, now: NOW + 2 });
    expect(await notes(accountId)).toEqual({ attached: { "Trattoria Da Mario/84.00/booked": "Team dinner" }, unattached: [] });
  });

  it("clears an unattached note by its old key", async () => {
    const accountId = freshAccount();
    await openStore().save(accountId, window, [tx(accountId, { status: "pending" })], { complete: true, now: NOW });
    const rowKey = await keyOf(accountId);
    await openStore().saveAnnotation(accountId, rowKey, { note: "Gone" }, NOW);
    await openStore().save(accountId, window, [], { complete: true, now: NOW + 1 });
    expect(await openStore().saveAnnotation(accountId, rowKey, { note: null }, NOW + 2)).toEqual({ found: true, annotation: undefined });
    expect(await notes(accountId)).toEqual({ attached: {}, unattached: [] });
  });

  it("leaves a booked note alone outside the replaced days and on an incomplete read", async () => {
    const accountId = freshAccount();
    await openStore().save(accountId, window, [tx(accountId, { reference: "keep" })], { complete: true, now: NOW });
    await openStore().saveAnnotation(accountId, await keyOf(accountId), { note: "Kept" }, NOW);
    await openStore().save(accountId, window, [tx(accountId, { reference: "other" })], { complete: false, now: NOW + 1, replaceBookedFrom: window.dateFrom });
    await openStore().save(accountId, window, [tx(accountId, { reference: "other" })], { complete: true, now: NOW + 2, replaceBookedFrom: "2026-11-25" });
    const { attached } = await notes(accountId);
    expect(Object.values(attached)).toEqual(["Kept"]);
  });

  it("keeps a note unattached when its booked payment is replaced by nothing", async () => {
    const accountId = freshAccount();
    await openStore().save(accountId, window, [tx(accountId, { reference: "R1" })], { complete: true, now: NOW });
    const rowKey = await keyOf(accountId);
    await openStore().saveAnnotation(accountId, rowKey, { note: "Refund due" }, NOW);
    await openStore().save(accountId, window, [], { complete: true, now: NOW + 1, replaceBookedFrom: window.dateFrom });
    expect(await notes(accountId)).toEqual({ attached: {}, unattached: ["Refund due"] });
    expect(await openStore().findRow(rowKey.slice(0, 16), [accountId])).toEqual({ storageId: accountId, rowKey });
  });

  it("keeps a booked note unattached when its payment goes and the same one the day before stays", async () => {
    const accountId = freshAccount();
    const yesterday = tx(accountId, { reference: "R0", transactionDate: "2026-11-19" });
    await openStore().save(accountId, window, [yesterday, tx(accountId, { reference: "R1" })], { complete: true, now: NOW });
    await openStore().saveAnnotation(accountId, await keyOf(accountId, ({ reference }) => reference === "R1"), { note: "Refund due" }, NOW);
    await openStore().save(accountId, window, [yesterday], { complete: true, now: NOW + 1, replaceBookedFrom: window.dateFrom });
    expect(await notes(accountId)).toEqual({ attached: {}, unattached: ["Refund due"] });
  });

  it("leaves a pending note on its row on an incomplete read", async () => {
    const accountId = freshAccount();
    await openStore().save(accountId, window, [tx(accountId, { status: "pending" })], { complete: true, now: NOW });
    await openStore().saveAnnotation(accountId, await keyOf(accountId), { note: "Team dinner" }, NOW);
    await openStore().save(accountId, window, [tx(accountId, { bookingDate: "2026-11-22" })], { complete: false, now: NOW + 1 });
    expect((await notes(accountId)).attached).toEqual({ "Trattoria Da Mario/84.00/pending": "Team dinner" });
  });

  it("never moves a lost note onto a transaction that has one of its own", async () => {
    const accountId = freshAccount();
    const booked = tx(accountId, { reference: "B", bookingDate: "2026-11-21" });
    await openStore().save(accountId, window, [tx(accountId, { status: "pending" }), booked], { complete: true, now: NOW });
    await openStore().saveAnnotation(accountId, await keyOf(accountId, ({ status }) => status === "pending"), { note: "Hold" }, NOW);
    await openStore().saveAnnotation(accountId, await keyOf(accountId, ({ status }) => status === "booked"), { note: "Booked" }, NOW);
    await openStore().save(accountId, window, [booked], { complete: true, now: NOW + 1 });
    expect(await notes(accountId)).toEqual({ attached: { "Trattoria Da Mario/84.00/booked": "Booked" }, unattached: ["Hold"] });
  });

  it("keeps a record it cannot read through every save, and sets none on it once its transaction is gone", async () => {
    const accountId = freshAccount();
    await openStore().save(accountId, window, [tx(accountId, { status: "pending" })], { complete: true, now: NOW });
    const rowKey = await keyOf(accountId);
    await openStore().saveAnnotation(accountId, rowKey, { note: "Team dinner" }, NOW);
    await db().prepare("UPDATE transaction_annotations SET sealed = 'not sealed' WHERE row_key = ?").bind(rowKey).run();
    await openStore().save(accountId, window, [], { complete: true, now: NOW + 1 });
    expect(await notes(accountId)).toEqual({ attached: {}, unattached: [] });
    // Nothing left to file a new note under: refused, and the record stays for whoever can read it.
    expect(await openStore().saveAnnotation(accountId, rowKey, { note: "Again" }, NOW + 2)).toEqual({ found: false });
    const kept = await db().prepare("SELECT COUNT(*) AS n FROM transaction_annotations WHERE row_key = ?").bind(rowKey).first<{ n: number }>();
    expect(kept!.n).toBe(1);
  });

  it("deletes an account's notes with its history", async () => {
    const [gone, kept] = [freshAccount(), freshAccount()];
    for (const accountId of [gone, kept]) {
      await openStore().save(accountId, window, [tx(accountId)], { complete: true, now: NOW });
      await openStore().saveAnnotation(accountId, await keyOf(accountId), { note: accountId }, NOW);
    }
    await openStore().deleteHistoryExcept([kept]);
    const left = (await db().prepare("SELECT COUNT(*) AS n FROM transaction_annotations").first<{ n: number }>())!.n;
    expect(left).toBe(1);
    expect((await notes(kept)).attached).toEqual({ "Trattoria Da Mario/84.00/booked": kept });
  });
});
