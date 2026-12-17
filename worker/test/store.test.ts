import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { PublicError } from "../src/errors";
import type { Transaction, TransactionPage } from "../src/finance";
import type { BankProvider, FinanceReader } from "../src/providers/types";
import { isOwnerRequest, ownerPrincipal } from "../src/lib/owner";
import { bankRateLimited } from "../src/providers/shared";
import { StoreCrypto } from "../src/store/crypto";
import { storedData } from "../src/store/stored-reads";
import { BACKFILL_DAYS, FALLBACK_BACKFILL_DAYS, retryTransient, SYNC_OVERLAP_DAYS, syncAccount, syncAll } from "../src/store/sync";
import { TransactionStore } from "../src/store/transaction-store";
import { addDays } from "../src/lib/dates";

const KEY = btoa(String.fromCharCode(...new Uint8Array(32).map((_, index) => index + 1)));
const OTHER_KEY = btoa(String.fromCharCode(...new Uint8Array(32).fill(7)));
const TODAY = "2026-11-28";
const NOW = Date.parse("2026-11-28T06:00:00Z");

let accountCounter = 0;
/** Each test uses its own account IDs, so tests never see each other's rows. */
const freshAccount = () => `acct-${Date.now()}-${(accountCounter += 1)}`;
const store = (key = KEY) => new TransactionStore(env.FINANCE_DB as unknown as D1Database, key);

const tx = (accountId: string, fields: Partial<Transaction> = {}): Transaction => ({
  accountId,
  amount: "12.50",
  currency: "EUR",
  direction: "debit",
  status: "booked",
  transactionDate: "2026-11-20",
  counterparty: "Coffee Bar",
  ...fields,
});

/** A bank that answers listTransactions from a function of the requested window. */
function bank(answer: (accountId: string, query: { dateFrom?: string; dateTo?: string }) => TransactionPage | Error) {
  const queries: Array<{ accountId: string; dateFrom?: string; dateTo?: string }> = [];
  return {
    queries,
    listTransactions: async (accountId: string, query: { dateFrom?: string; dateTo?: string }) => {
      queries.push({ accountId, ...query });
      const page = answer(accountId, query);
      if (page instanceof Error) throw page;
      return page;
    },
  };
}

/** A bank that also finds the earliest day it shares, answering each longest-read page by its continuation key. */
function longestBank(longest: (continuationKey: string | undefined) => TransactionPage | Error, answer: Parameters<typeof bank>[0]) {
  const longestKeys: Array<string | undefined> = [];
  return {
    ...bank(answer),
    longestKeys,
    listLongestTransactions: async (_accountId: string, continuationKey?: string) => {
      longestKeys.push(continuationKey);
      const page = longest(continuationKey);
      if (page instanceof Error) throw page;
      return page;
    },
  };
}

const account = (accountId: string, institution = "A") =>
  ({ accountId, institution, country: "IT", currency: "EUR", cashAccountType: "current" as const });
/** What syncAccount needs to know about an account: its stable ID and summary. */
const entry = (accountId: string, storageId = accountId) => ({ storageId, account: account(accountId) });
const SYNC = { trigger: "scheduled" as const, full: false, today: TODAY };

/** A provider whose reader is `reader`; by default it lists no accounts. */
function provider(name: "enable_banking" | "truelayer", reader: Partial<FinanceReader> = {}): BankProvider {
  const full: FinanceReader = {
    listAccounts: async () => [],
    listTransactions: async () => ({ transactions: [] }),
    getBalances: async () => ({ balances: [], errors: [] }),
    connectionStatuses: async () => [],
    ...reader,
  };
  return { name, label: name, ownsAccountId: () => true, reader: () => full, setup: { handle: async () => undefined, section: async () => "", connections: async () => [], remove: async () => undefined, startConnect: async () => "" } };
}

describe("StoreCrypto", () => {
  it("opens what it sealed only with the same row binding and key", async () => {
    const crypto = new StoreCrypto(KEY);
    const sealed = await crypto.seal("secret payee", "row-1");
    expect(sealed).not.toContain("secret");
    await expect(crypto.open(sealed, "row-1")).resolves.toBe("secret payee");
    await expect(crypto.open(sealed, "row-2")).rejects.toThrow();
    await expect(new StoreCrypto(OTHER_KEY).open(sealed, "row-1")).rejects.toThrow();
  });

  it("gives equal row keys for equal material and different ones per key", async () => {
    const crypto = new StoreCrypto(KEY);
    expect(await crypto.rowKey("a")).toBe(await crypto.rowKey("a"));
    expect(await crypto.rowKey("a")).not.toBe(await crypto.rowKey("b"));
    expect(await crypto.rowKey("a")).not.toBe(await new StoreCrypto(OTHER_KEY).rowKey("a"));
  });

  it("refuses a key that is not 32 bytes", () => {
    expect(() => new StoreCrypto(btoa("short"))).toThrow(/STORE_ENCRYPTION_KEY/);
  });
});

describe("TransactionStore", () => {
  const window = { dateFrom: "2026-11-01", dateTo: TODAY };

  it("stores every field sealed, leaving only dates and status readable", async () => {
    const accountId = freshAccount();
    const savedAt = NOW + 777_001;
    await store().save(accountId, window, [tx(accountId, { description: "Rent for flat 3B", reference: "E-1" })], { complete: true, now: savedAt });
    const raw = await (env.FINANCE_DB as unknown as D1Database)
      .prepare("SELECT * FROM stored_transactions WHERE last_seen_at = ?").bind(savedAt).all();
    expect(raw.results).toHaveLength(1);
    const text = JSON.stringify(raw.results);
    expect(text).not.toContain(accountId);
    expect(text).not.toContain("Rent");
    expect(text).not.toContain("Coffee");
    expect(text).not.toContain("12.50");
    expect(text).not.toContain("E-1");
    expect(raw.results[0]).toMatchObject({ status: "booked", first_date: "2026-11-20", last_date: "2026-11-20" });
    const [read] = await store().read(accountId, window);
    expect(read?.transaction).toEqual(tx(accountId, { description: "Rent for flat 3B", reference: "E-1" }));
  });

  it("keeps two identical payments on one day apart and does not duplicate them on re-sync", async () => {
    const accountId = freshAccount();
    const twice = [tx(accountId), tx(accountId)];
    await store().save(accountId, window, twice, { complete: true, now: NOW });
    await store().save(accountId, window, twice, { complete: true, now: NOW + 1 });
    expect(await store().read(accountId, window)).toHaveLength(2);
  });

  it("replaces pending payments with what a complete read returns", async () => {
    const accountId = freshAccount();
    const pending = tx(accountId, { status: "pending", counterparty: "Hotel hold" });
    await store().save(accountId, window, [pending], { complete: true, now: NOW });
    const booked = tx(accountId, { counterparty: "Hotel", bookingDate: "2026-11-22" });
    await store().save(accountId, window, [booked], { complete: true, now: NOW + 1 });
    const read = await store().read(accountId, window);
    expect(read.map(({ transaction }) => transaction.counterparty)).toEqual(["Hotel"]);
  });

  it("turns a pending payment into its booked version when the bank keeps the reference", async () => {
    const accountId = freshAccount();
    await store().save(accountId, window, [tx(accountId, { status: "pending", reference: "R1" })], { complete: false, now: NOW });
    await store().save(accountId, window, [tx(accountId, { status: "booked", reference: "R1" })], { complete: false, now: NOW });
    const read = await store().read(accountId, window);
    expect(read).toHaveLength(1);
    expect(read[0]?.transaction.status).toBe("booked");
  });

  it("replaces a booked payment whose entry reference the bank changed, only over the days asked", async () => {
    const accountId = freshAccount();
    const before = [
      tx(accountId, { reference: "gen-1", counterparty: "Corrected" }),
      tx(accountId, { reference: "old", transactionDate: "2026-10-20", counterparty: "Older" }),
      tx(accountId, { reference: "spans", transactionDate: "2026-10-30", bookingDate: "2026-11-02", counterparty: "Spans" }),
    ];
    await store().save(accountId, { dateFrom: "2026-10-01", dateTo: TODAY }, before, { complete: true, now: NOW });
    // The bank corrected the booking date, so its generated reference changed too.
    const corrected = tx(accountId, { reference: "gen-2", bookingDate: "2026-11-21", counterparty: "Corrected" });
    await store().save(accountId, window, [corrected], { complete: true, now: NOW + 1, replaceBookedFrom: "2026-11-01" });
    const read = await store().read(accountId, { dateFrom: "2026-10-01", dateTo: TODAY });
    expect(read.map(({ transaction }) => transaction.reference).sort()).toEqual(["gen-2", "old", "spans"]);
  });

  it("keeps every booked row the read returned, identical payments included, and touches no other account", async () => {
    const accountId = freshAccount();
    const neighbour = freshAccount();
    const twice = [tx(accountId, { reference: "X" }), tx(accountId), tx(accountId), tx(accountId, { reference: "Y" })];
    await store().save(accountId, window, twice, { complete: true, now: NOW });
    await store().save(neighbour, window, [tx(neighbour, { reference: "N" })], { complete: true, now: NOW });
    await store().save(accountId, window, twice.slice(0, 3), { complete: true, now: NOW + 1, replaceBookedFrom: window.dateFrom });
    expect((await store().read(accountId, window)).map(({ transaction }) => transaction.reference ?? "-").sort()).toEqual(["-", "-", "X"]);
    await store().save(accountId, window, twice.slice(0, 2), { complete: true, now: NOW + 2, replaceBookedFrom: window.dateFrom });
    expect(await store().read(accountId, window)).toHaveLength(2);
    expect(await store().read(neighbour, window)).toHaveLength(1);
  });

  it("never replaces before the window it was given", async () => {
    const accountId = freshAccount();
    await store().save(accountId, { dateFrom: "2026-10-01", dateTo: TODAY },
      [tx(accountId, { reference: "before", transactionDate: "2026-10-20" })], { complete: true, now: NOW });
    await store().save(accountId, window, [], { complete: true, now: NOW + 1, replaceBookedFrom: "2026-10-01" });
    expect(await store().read(accountId, { dateFrom: "2026-10-01", dateTo: TODAY })).toHaveLength(1);
  });

  it("drops no booked row without replaceBookedFrom or from an incomplete read", async () => {
    const accountId = freshAccount();
    await store().save(accountId, window, [tx(accountId, { reference: "A" })], { complete: true, now: NOW });
    await store().save(accountId, window, [tx(accountId, { reference: "B" })], { complete: true, now: NOW + 1 });
    await store().save(accountId, window, [], { complete: false, now: NOW + 2, replaceBookedFrom: window.dateFrom });
    expect(await store().read(accountId, window)).toHaveLength(2);
  });

  it("only adds booked rows from an incomplete read and leaves coverage alone", async () => {
    const accountId = freshAccount();
    await store().save(accountId, window, [tx(accountId), tx(accountId, { status: "pending", amount: "1.00" })], { complete: false, now: NOW });
    expect((await store().read(accountId, window)).map(({ transaction }) => transaction.status)).toEqual(["booked"]);
    expect(await store().coverage(accountId)).toBeUndefined();
  });

  it("grows coverage across touching windows and restarts it after a gap", async () => {
    const accountId = freshAccount();
    await store().save(accountId, { dateFrom: "2026-01-01", dateTo: "2026-06-30" }, [], { complete: true, now: NOW });
    await store().save(accountId, { dateFrom: "2026-06-20", dateTo: "2026-07-31" }, [], { complete: true, now: NOW + 1 });
    expect(await store().coverage(accountId)).toEqual({ from: "2026-01-01", to: "2026-07-31", syncedAt: NOW + 1 });
    await store().save(accountId, { dateFrom: "2026-09-01", dateTo: "2026-09-30" }, [], { complete: true, now: NOW + 2 });
    expect(await store().coverage(accountId)).toEqual({ from: "2026-09-01", to: "2026-09-30", syncedAt: NOW + 2 });
  });

  it("reads a range by any of a transaction's dates, and always includes undated ones", async () => {
    const accountId = freshAccount();
    await store().save(accountId, window, [
      tx(accountId, { transactionDate: "2026-10-30", bookingDate: "2026-11-02", counterparty: "spans" }),
      tx(accountId, { transactionDate: "2026-10-01", counterparty: "before" }),
      { accountId, amount: "3.00", currency: "EUR", direction: "credit", status: "booked", counterparty: "undated" },
    ], { complete: true, now: NOW });
    const read = await store().read(accountId, { dateFrom: "2026-11-01", dateTo: "2026-11-30" });
    expect(read.map(({ transaction }) => transaction.counterparty).sort()).toEqual(["spans", "undated"]);
  });

  it("starts a long read's coverage at the oldest transaction the bank returned, or 89 days back", async () => {
    // The bank accepts two years and answers with the last four months only.
    const accountId = freshAccount();
    const source = bank(() => ({ transactions: [tx(accountId, { transactionDate: "2026-07-20" })] }));
    await syncAccount(source, store(), entry(accountId), { today: TODAY, full: false }, () => NOW);
    expect(await store().coverage(accountId)).toMatchObject({ from: "2026-07-20", to: TODAY });
    // An account opened a few weeks ago: every bank shares the last 89 days, so they all count.
    const recent = freshAccount();
    await syncAccount(bank(() => ({ transactions: [tx(recent, { transactionDate: "2026-11-15" })] })), store(), entry(recent),
      { today: TODAY, full: false }, () => NOW);
    expect((await store().coverage(recent))?.from).toBe(addDays(TODAY, -FALLBACK_BACKFILL_DAYS));
    // An account with nothing to show: only the days every bank shares count as read.
    const quiet = freshAccount();
    await syncAccount(bank(() => ({ transactions: [] })), store(), entry(quiet), { today: TODAY, full: false }, () => NOW);
    expect((await store().coverage(quiet))?.from).toBe(addDays(TODAY, -FALLBACK_BACKFILL_DAYS));
  });

  it("keeps one sealed balance snapshot per account per day", async () => {
    const accountId = freshAccount();
    const balance = (amount: string) =>
      ({ accountId, institution: "Bank", country: "IT", amount, currency: "EUR", balanceType: "closing_booked" as const });
    await store().saveBalances(TODAY, [{ storageId: accountId, balances: [balance("100.00")] }], NOW);
    await store().saveBalances(TODAY, [{ storageId: accountId, balances: [balance("90.00")] }], NOW + 1);
    expect(await store().latestBalances(accountId)).toEqual({ date: TODAY, takenAt: NOW + 1, balances: [balance("90.00")] });
  });
});

describe("syncAccount", () => {
  it("backfills on the first run and then reads only from the overlap", async () => {
    const accountId = freshAccount();
    const source = bank(() => ({ transactions: [tx(accountId)] }));
    await syncAccount(source, store(), entry(accountId), { today: TODAY, full: false }, () => NOW);
    expect(source.queries[0]).toMatchObject({ dateFrom: addDays(TODAY, -BACKFILL_DAYS), dateTo: TODAY });
    await syncAccount(source, store(), entry(accountId), { today: "2026-11-29", full: false }, () => NOW + 1);
    expect(source.queries[1]).toMatchObject({ dateFrom: "2026-11-15", dateTo: "2026-11-29" });
    expect(await store().read(accountId, { dateFrom: "2026-11-01", dateTo: "2026-11-30" })).toHaveLength(1);
  });

  it("reads everything again from the backfill start when the owner asks for a full sync", async () => {
    const accountId = freshAccount();
    await store().save(accountId, { dateFrom: addDays(TODAY, -89), dateTo: TODAY }, [], { complete: true, now: NOW });
    const source = bank(() => ({ transactions: [tx(accountId, { transactionDate: "2025-06-01" })] }));
    await syncAccount(source, store(), entry(accountId), { today: TODAY, full: true }, () => NOW);
    expect(source.queries[0]?.dateFrom).toBe(addDays(TODAY, -BACKFILL_DAYS));
    // Covered from the oldest transaction the bank returned, not from the window start.
    expect(await store().coverage(accountId)).toMatchObject({ from: "2025-06-01" });
  });

  it("lets a bank's answer replace booked rows over the last 89 days only, never older history", async () => {
    const accountId = freshAccount();
    const stored = [
      tx(accountId, { reference: "gen-1", transactionDate: "2026-11-20" }),
      tx(accountId, { reference: "spring", transactionDate: "2026-03-01" }),
    ];
    await store().save(accountId, { dateFrom: "2026-01-01", dateTo: TODAY }, stored, { complete: true, now: NOW });
    // A full re-read the bank quietly answers with recent days only, the payment under a new reference.
    const source = bank(() => ({ transactions: [tx(accountId, { reference: "gen-2", transactionDate: "2026-11-20" })] }));
    await syncAccount(source, store(), entry(accountId), { today: TODAY, full: true }, () => NOW + 1);
    const read = await store().read(accountId, { dateFrom: "2026-01-01", dateTo: TODAY });
    expect(read.map(({ transaction }) => transaction.reference).sort()).toEqual(["gen-2", "spring"]);
  });

  it("backfills in one longest read where the provider finds the earliest day, then reads the overlap", async () => {
    const accountId = freshAccount();
    const source = longestBank((continuationKey) => continuationKey === undefined
      ? { transactions: [tx(accountId, { transactionDate: "2025-10-03" })], continuationKey: "p2" }
      : { transactions: [tx(accountId, { reference: "recent" })] }, () => ({ transactions: [tx(accountId)] }));
    await syncAccount(source, store(), entry(accountId), { today: TODAY, full: false }, () => NOW);
    expect(source.longestKeys).toEqual([undefined, "p2"]);
    expect(source.queries).toEqual([]);
    expect(await store().coverage(accountId)).toMatchObject({ from: "2025-10-03", to: TODAY });
    await syncAccount(source, store(), entry(accountId), { today: TODAY, full: false }, () => NOW + 1);
    expect(source.longestKeys).toHaveLength(2);
    expect(source.queries[0]?.dateFrom).toBe(addDays(TODAY, -SYNC_OVERLAP_DAYS));
  });

  it("counts only the 89 shared days when the longest read returns nothing", async () => {
    const accountId = freshAccount();
    const source = longestBank(() => ({ transactions: [] }), () => ({ transactions: [] }));
    await syncAccount(source, store(), entry(accountId), { today: TODAY, full: false }, () => NOW);
    expect((await store().coverage(accountId))?.from).toBe(addDays(TODAY, -FALLBACK_BACKFILL_DAYS));
  });

  it("steps down through set periods only when the bank refuses the longest read's period", async () => {
    const accountId = freshAccount();
    const failing = (error: Error) => longestBank(() => error, () => ({ transactions: [tx(accountId)] }));
    const source = failing(new PublicError("too far back", "provider_period_unavailable"));
    await syncAccount(source, store(), entry(accountId), { today: TODAY, full: false }, () => NOW);
    expect(source.queries[0]?.dateFrom).toBe(addDays(TODAY, -BACKFILL_DAYS));
    expect(await store().read(accountId, { dateFrom: "2026-11-01", dateTo: TODAY })).toHaveLength(1);

    // Any other failure, a rate limit above all, would fail the set periods the same way.
    for (const error of [bankRateLimited(), new PublicError("Reconnect.", "provider_reauthorization_required")]) {
      const other = failing(error);
      await expect(syncAccount(other, store(), entry(freshAccount()), { today: TODAY, full: false }, () => NOW))
        .rejects.toMatchObject({ code: error.code });
      expect(other.queries).toEqual([]);
    }
  });

  it("replaces nothing and keeps coverage when a read is cut short", async () => {
    for (const source of [
      // The longest read, and a set period, whose cursor repeats.
      () => longestBank(() => ({ transactions: [], continuationKey: "p2" }), () => ({ transactions: [] })),
      (accountId: string) => bank(() => ({ transactions: [tx(accountId, { reference: "new" })], continuationKey: "same" })),
    ]) {
      const accountId = freshAccount();
      await store().save(accountId, { dateFrom: "2026-11-01", dateTo: "2026-11-27" }, [tx(accountId, { reference: "kept" })],
        { complete: false, now: NOW });
      await syncAccount(source(accountId), store(), entry(accountId), { today: TODAY, full: true }, () => NOW + 1);
      const read = await store().read(accountId, { dateFrom: "2026-11-01", dateTo: TODAY });
      expect(read.map(({ transaction }) => transaction.reference)).toContain("kept");
      expect(await store().coverage(accountId)).toBeUndefined();
    }
  });

  it("replaces nothing when a complete answer comes back empty, and only from its oldest booked day otherwise", async () => {
    const accountId = freshAccount();
    const stored = [
      tx(accountId, { reference: "early", transactionDate: "2026-11-16" }),
      tx(accountId, { reference: "late", transactionDate: "2026-11-22" }),
    ];
    await store().save(accountId, { dateFrom: "2026-10-01", dateTo: TODAY }, stored, { complete: true, now: NOW });
    await syncAccount(bank(() => ({ transactions: [] })), store(), entry(accountId), { today: TODAY, full: false }, () => NOW + 1);
    const range = { dateFrom: "2026-10-01", dateTo: TODAY };
    expect((await store().read(accountId, range)).map(({ transaction }) => transaction.reference).sort()).toEqual(["early", "late"]);
    // A short answer starting on the 20th says nothing about the days before it.
    await syncAccount(bank(() => ({ transactions: [tx(accountId, { reference: "other", transactionDate: "2026-11-20" })] })),
      store(), entry(accountId), { today: TODAY, full: false }, () => NOW + 2);
    expect((await store().read(accountId, range)).map(({ transaction }) => transaction.reference).sort()).toEqual(["early", "other"]);
  });

  it("keeps a payment dated on the first day read, which a UTC-filtered window may have left out", async () => {
    const accountId = freshAccount();
    const firstDay = addDays(TODAY, -SYNC_OVERLAP_DAYS);
    const stored = [
      tx(accountId, { reference: "after-midnight", transactionDate: undefined, bookingDate: firstDay }),
      tx(accountId, { reference: "gen-1", transactionDate: undefined, bookingDate: "2026-11-20" }),
    ];
    await store().save(accountId, { dateFrom: "2026-10-01", dateTo: TODAY }, stored, { complete: true, now: NOW });
    const source = bank(() => ({ transactions: [tx(accountId, { reference: "gen-2", transactionDate: undefined, bookingDate: "2026-11-20" })] }));
    await syncAccount(source, store(), entry(accountId), { today: TODAY, full: false }, () => NOW + 1);
    expect(source.queries[0]?.dateFrom).toBe(firstDay);
    const read = await store().read(accountId, { dateFrom: "2026-10-01", dateTo: TODAY });
    expect(read.map(({ transaction }) => transaction.reference).sort()).toEqual(["after-midnight", "gen-2"]);
  });

  it("starts where coverage ends after missed runs, so no gap opens", async () => {
    const accountId = freshAccount();
    await store().save(accountId, { dateFrom: "2026-01-01", dateTo: "2026-10-01" }, [], { complete: true, now: NOW });
    const source = bank(() => ({ transactions: [] }));
    await syncAccount(source, store(), entry(accountId), { today: TODAY, full: false }, () => NOW);
    expect(source.queries[0]?.dateFrom).toBe("2026-09-30");
    expect(await store().coverage(accountId)).toMatchObject({ from: "2026-01-01", to: TODAY });
  });

  it("steps the first read down until the bank accepts the period", async () => {
    const accountId = freshAccount();
    // A bank whose consent reaches 13 months back.
    const limit = addDays(TODAY, -400);
    const source = bank((_, query) => query.dateFrom! < limit
      ? new PublicError("too far back", "provider_period_unavailable")
      : { transactions: [tx(accountId, { transactionDate: addDays(TODAY, -390) })] });
    await syncAccount(source, store(), entry(accountId), { today: TODAY, full: false }, () => NOW);
    expect(source.queries.map(({ dateFrom }) => dateFrom))
      .toEqual([730, 548, 395].map((days) => addDays(TODAY, -days)));
    expect(await store().coverage(accountId)).toMatchObject({ from: addDays(TODAY, -390) });
  });

  it("falls back as far as the last step, and stops at any other error", async () => {
    const refusing = freshAccount();
    const source = bank((_, query) => query.dateFrom === addDays(TODAY, -FALLBACK_BACKFILL_DAYS)
      ? { transactions: [] }
      : new PublicError("too far back", "provider_period_unavailable"));
    await syncAccount(source, store(), entry(refusing), { today: TODAY, full: false }, () => NOW);
    expect(await store().coverage(refusing)).toMatchObject({ from: addDays(TODAY, -FALLBACK_BACKFILL_DAYS) });

    const failing = bank(() => new PublicError("bank down", "provider_error"));
    await expect(syncAccount(failing, store(), entry(freshAccount()), { today: TODAY, full: false }, () => NOW)).rejects.toMatchObject({ code: "provider_error" });
    // Tried twice: a 5xx is retried once as momentary, then the read gives up.
    expect(failing.queries).toHaveLength(2);
  });

  it("does not retry after a rate limit", async () => {
    const accountId = freshAccount();
    const source = bank(() => bankRateLimited());
    await expect(syncAccount(source, store(), entry(accountId), { today: TODAY, full: false }, () => NOW)).rejects.toThrow(PublicError);
    expect(source.queries).toHaveLength(1);
  });
});

describe("retryTransient", () => {
  it("retries a timeout once and gives up on rate limits at once", async () => {
    let attempts = 0;
    await expect(retryTransient(async () => {
      attempts += 1;
      if (attempts === 1) throw new PublicError("timed out", "provider_timeout");
      return "ok";
    })).resolves.toBe("ok");
    expect(attempts).toBe(2);

    let limited = 0;
    await expect(retryTransient(async () => {
      limited += 1;
      throw new PublicError("slow down", "provider_rate_limited");
    })).rejects.toThrow("slow down");
    expect(limited).toBe(1);
  });
});

describe("syncAll", () => {
  it("stops a bank after a rate limit, still syncs other banks, and records the run", async () => {
    const [a1, a2, b1] = [freshAccount(), freshAccount(), freshAccount()];
    const transactions = bank((accountId) => accountId === a1 ? bankRateLimited() : { transactions: [tx(accountId)] });
    const run = await syncAll([provider("enable_banking", {
      listAccounts: async () => [account(a1, "A"), account(a2, "A"), account(b1, "B")],
      listTransactions: transactions.listTransactions,
    })], store(), SYNC, {}, () => NOW);
    expect(transactions.queries.map(({ accountId }) => accountId)).not.toContain(a2);
    expect(run).toMatchObject({ accountsSynced: 1, accountsFailed: 2, transactionsSaved: 1, errorCodes: ["aspsp_rate_limited"] });
    expect(await store().lastRun()).toMatchObject({ trigger: "scheduled", accountsSynced: 1 });
  });

  it("adds up what banks synced in parallel saved", async () => {
    const accounts = [freshAccount(), freshAccount(), freshAccount()];
    const run = await syncAll([provider("enable_banking", {
      listAccounts: async () => accounts.map((accountId, index) => account(accountId, `Bank ${index}`)),
      listTransactions: async (accountId) => {
        // Different delays, so the banks finish in a different order than they started.
        await new Promise((resolve) => setTimeout(resolve, 5 * (3 - accounts.indexOf(accountId))));
        return { transactions: [tx(accountId), tx(accountId, { amount: "1.00" })] };
      },
    })], store(), SYNC, {}, () => NOW);
    expect(run.transactionsSaved).toBe(6);
  });
});

describe("storedData", () => {
  const summary = (accountId: string, institution = "Bank A") =>
    ({ accountId, institution, country: "IT", currency: "EUR", cashAccountType: "current" as const });
  const directory = async (entries: Array<{ storageId: string; accountId: string }>) => {
    await store().saveDirectory({
      accounts: entries.map(({ storageId, accountId }) => ({ provider: "enable_banking", storageId, account: summary(accountId) })),
      connections: [{ provider: "enable_banking", institution: "Bank A", state: "active" }],
      savedAt: NOW,
    });
  };

  it("answers history from the store only, under today's account ID, as of the last sync", async () => {
    const [oldId, newId, storageId] = [freshAccount(), freshAccount(), `stable-${freshAccount()}`];
    await store().save(storageId, { dateFrom: "2026-01-01", dateTo: "2026-11-27" },
      [tx(oldId, { transactionDate: "2026-03-01" }), tx(oldId, { transactionDate: "2026-11-25", amount: "3.00" })],
      { complete: true, now: NOW - 1000 });
    await directory([{ storageId, accountId: newId }]);
    const history = await storedData(store()).analyzed({ dateFrom: "2026-02-01", dateTo: TODAY });
    expect(history.transactions.map(({ accountId, amount }) => [accountId, amount]).sort())
      .toEqual([[newId, "12.50"], [newId, "3.00"]]);
    expect(history).toMatchObject({ unsynced: [], knownFrom: "2026-01-01", dataAsOf: new Date(NOW - 1000).toISOString() });
  });

  it("reports an account with no stored history as not synced, and the others still answer", async () => {
    const [synced, unsynced] = [freshAccount(), freshAccount()];
    await store().save(`s-${synced}`, { dateFrom: "2026-10-01", dateTo: TODAY }, [tx(synced)], { complete: true, now: NOW });
    await directory([{ storageId: `s-${synced}`, accountId: synced }, { storageId: `s-${unsynced}`, accountId: unsynced }]);
    const data = storedData(store());
    const history = await data.analyzed({ dateFrom: "2026-11-01", dateTo: TODAY });
    expect(history.transactions).toHaveLength(1);
    expect(history.unsynced).toMatchObject([{ accountId: unsynced, code: "not_synced" }]);
    await expect(data.analyzed({ dateFrom: "2026-11-01", dateTo: TODAY }, unsynced)).rejects.toMatchObject({ code: "not_synced" });
    await expect(data.analyzed({ dateFrom: "2026-11-01", dateTo: TODAY }, "unknown")).rejects.toMatchObject({ code: "unknown_account" });
  });

  it("lists accounts, connections and the latest balances from the last sync", async () => {
    const [withBalance, without] = [freshAccount(), freshAccount()];
    const balance = { accountId: "old-id", institution: "Bank A", country: "IT", currency: "EUR", amount: "100.00", balanceType: "closing_booked" as const };
    await store().saveBalances("2026-11-27", [{ storageId: `s-${withBalance}`, balances: [{ ...balance, amount: "90.00" }] }], NOW);
    await store().saveBalances(TODAY, [{ storageId: `s-${withBalance}`, balances: [balance] }], NOW);
    await directory([{ storageId: `s-${withBalance}`, accountId: withBalance }, { storageId: `s-${without}`, accountId: without }]);
    const data = storedData(store());
    const listed = await data.accounts();
    expect(listed.accounts.map(({ accountId }) => accountId)).toEqual([withBalance, without]);
    expect(listed.connections).toEqual([{ provider: "enable_banking", institution: "Bank A", state: "active" }]);
    expect(await data.balances()).toMatchObject({
      balances: [{ ...balance, accountId: withBalance }],
      errors: [{ accountId: without, code: "not_synced" }],
      dataAsOf: new Date(NOW).toISOString(),
    });
    await expect(data.balances(without)).rejects.toMatchObject({ code: "not_synced" });
  });

  it("says no sync has run when there is no account list yet", async () => {
    await (env.FINANCE_DB as unknown as D1Database).prepare("DELETE FROM store_meta WHERE name = 'directory'").run();
    await expect(storedData(store()).accounts()).rejects.toMatchObject({ code: "not_synced" });
  });
});

describe("syncAll stays within each bank's daily allowance", () => {
  const HOUR = 3_600_000;
  /** A bank that lets each account be read `allowed` times, then refuses (ACCESS_EXCEEDED). */
  function strictBank(accountId: string, allowed: number) {
    const calls = { transactions: 0, balances: 0, refused: 0 };
    const counted = () => {
      // Every call so far, this one included, that the bank answered or is about to.
      if (calls.transactions + calls.balances - calls.refused > allowed) {
        calls.refused += 1;
        return true;
      }
      return false;
    };
    const value = provider("enable_banking", {
      listAccounts: async () => [account(accountId, "Strict Bank")],
      listTransactions: async () => {
        calls.transactions += 1;
        if (counted()) throw bankRateLimited();
        return { transactions: [] };
      },
      getBalances: async () => {
        calls.balances += 1;
        if (counted()) throw bankRateLimited();
        return { balances: [], errors: [] };
      },
    });
    return { value, calls };
  }

  it("learns from a refusal, skips the refused account's balances, and spaces later runs", async () => {
    const accountId = freshAccount();
    // Four reads a day, two per run: the third scheduled run is refused.
    const { value, calls } = strictBank(accountId, 4);
    const at = (hours: number) => () => NOW + hours * HOUR;
    await syncAll([value], store(), SYNC, {}, at(0));
    await syncAll([value], store(), SYNC, {}, at(6));
    const refused = await syncAll([value], store(), SYNC, {}, at(12));
    expect(refused).toMatchObject({ accountsFailed: 1 });
    // The refused account's balances were not asked for: they count against the same allowance.
    expect(calls).toMatchObject({ transactions: 3, balances: 2 });
    expect(await store().runsPerDay(accountId, NOW + 12 * HOUR)).toBe(3);

    // Refused again at 18h: two runs a day, so reads are now twelve hours apart.
    await syncAll([value], store(), SYNC, {}, at(18));
    expect(await store().runsPerDay(accountId, NOW + 18 * HOUR)).toBe(2);

    // A new day: the bank allows four reads again.
    calls.transactions = 0; calls.balances = 0; calls.refused = 0;
    await syncAll([value], store(), SYNC, {}, at(24));
    expect(calls).toMatchObject({ transactions: 1, balances: 1, refused: 0 });
    const deferred = await syncAll([value], store(), SYNC, {}, at(30));
    expect(deferred).toMatchObject({ accountsSynced: 0, accountsFailed: 0, accountsDeferred: 1 });
    // Saved with the run, so the status can say why an account was not read.
    expect(await store().lastRun()).toMatchObject({ accountsSynced: 0, accountsFailed: 0, accountsDeferred: 1 });
    expect(calls.transactions).toBe(1);
    await syncAll([value], store(), SYNC, {}, at(36));
    expect(calls).toMatchObject({ transactions: 2, refused: 0 });

    // Sync now, with the owner present, is never held back.
    await syncAll([value], store(), { ...SYNC, trigger: "manual" }, {}, at(37));
    expect(calls.transactions).toBe(3);
  });
});

describe("syncAll saves the account list the tools show", () => {
  type Connection = { institution: string; country: string; state: "active" | "expired"; connectionId?: string };
  /** A provider listing `accounts`, filed under s-<accountId>, with `connections`. */
  const listing = (name: "enable_banking" | "truelayer", accounts: ReturnType<typeof account>[], connections: Connection[] = [],
    reader: Partial<FinanceReader> = {}) => provider(name, {
    listAccounts: async () => accounts,
    storageIds: async () => new Map(accounts.map(({ accountId }) => [accountId, `s-${accountId}`])),
    connectionStatuses: async () => connections,
    ...reader,
  });
  const active = (institution: string): Connection => ({ institution, country: "IT", state: "active" });
  const listed = async () => (await store().directory())?.accounts.map(({ account: { accountId } }) => accountId);

  it("replaces the list, keeping accounts of a provider that could not be listed or a bank still connected", async () => {
    const [eb, tl, expired] = [freshAccount(), freshAccount(), freshAccount()];
    await syncAll([
      listing("enable_banking", [account(eb, "Intesa"), account(expired, "Old Bank")], [active("Intesa"), active("Old Bank")]),
      listing("truelayer", [account(tl, "Starling")], [active("Starling")]),
    ], store(), { ...SYNC, trigger: "manual" }, {}, () => NOW);
    expect(await listed()).toEqual([eb, expired, tl]);

    // TrueLayer fails; Old Bank's consent expired, so the bank no longer lists its accounts.
    await syncAll([
      listing("enable_banking", [account(eb, "Intesa")], [active("Intesa"), { ...active("Old Bank"), state: "expired" }]),
      listing("truelayer", [], [], { listAccounts: async () => { throw new PublicError("down", "provider_error"); } }),
    ], store(), SYNC, {}, () => NOW);
    expect((await listed())?.sort()).toEqual([eb, expired, tl].sort());
    expect((await store().directory())?.connections).toHaveLength(2);

    // Old Bank removed; TrueLayer answers again without that account. Both leave the
    // list, and so does their stored history.
    expect(await store().coverage(`s-${expired}`)).toBeDefined();
    await syncAll([listing("enable_banking", [account(eb, "Intesa")], [active("Intesa")]), listing("truelayer", [])],
      store(), SYNC, {}, () => NOW);
    expect(await listed()).toEqual([eb]);
    for (const removed of [expired, tl]) {
      expect(await store().coverage(`s-${removed}`)).toBeUndefined();
      expect(await store().read(`s-${removed}`, { dateFrom: "2000-01-01", dateTo: TODAY })).toEqual([]);
      expect(await store().latestBalances(`s-${removed}`)).toBeUndefined();
    }
    expect(await store().coverage(`s-${eb}`)).toBeDefined();
  });

  it("keeps the history of a provider whose every consent ended, until the bank is removed", async () => {
    const only = freshAccount();
    await syncAll([listing("enable_banking", [account(only, "Old Bank")], [active("Old Bank")])],
      store(), { ...SYNC, trigger: "manual" }, {}, () => NOW);
    // The only consent ended: the provider lists no account at all (setup_required).
    const ended = { listAccounts: async () => { throw new PublicError("none", "setup_required"); } };
    const run = await syncAll([listing("enable_banking", [], [{ ...active("Old Bank"), state: "expired" }], ended)],
      store(), SYNC, {}, () => NOW);
    expect(await listed()).toContain(only);
    expect(await store().coverage(`s-${only}`)).toBeDefined();
    expect(run.errorCodes).not.toContain("setup_required");

    // Removed: no connection is left, so the account and its history go.
    await syncAll([listing("enable_banking", [], [], ended)], store(), SYNC, {}, () => NOW);
    expect(await listed()).not.toContain(only);
    expect(await store().coverage(`s-${only}`)).toBeUndefined();
  });

  it("finds an unlisted account's connection by its ID, even when the bank went unnamed at connect", async () => {
    const [kept, other] = [freshAccount(), freshAccount()];
    // The connection's bank could not be named when it was made; its accounts know theirs.
    const unnamed = { institution: "UK bank", country: "GB", connectionId: "tl-unnamed" };
    const named = { institution: "Monzo", country: "GB", connectionId: "tl-named" };
    const via = (accountId: string, institution: string, connectionId: string) => ({ ...account(accountId, institution), connectionId });
    await syncAll([listing("truelayer", [via(kept, "Barclays", "tl-unnamed"), via(other, "Monzo", "tl-named")],
      [{ ...unnamed, state: "active" }, { ...named, state: "active" }])], store(), { ...SYNC, trigger: "manual" }, {}, () => NOW);

    // Its consent ends while the other connection still works: the account is kept.
    await syncAll([listing("truelayer", [via(other, "Monzo", "tl-named")],
      [{ ...unnamed, state: "expired" }, { ...named, state: "active" }])], store(), SYNC, {}, () => NOW);
    expect(await listed()).toContain(kept);
    expect(await store().coverage(`s-${kept}`)).toBeDefined();
    // The saved states the tools show still leave the IDs out.
    expect((await store().directory())?.connections.some((connection) => "connectionId" in connection)).toBe(false);

    // Removed: its ID is gone, so the account and its history go.
    await syncAll([listing("truelayer", [via(other, "Monzo", "tl-named")], [{ ...named, state: "active" }])], store(), SYNC, {}, () => NOW);
    expect(await listed()).not.toContain(kept);
    expect(await store().coverage(`s-${kept}`)).toBeUndefined();
  });

  it("keeps the accounts and history of a provider left out of the sync, as when its secrets are being fixed", async () => {
    const [eb, tl] = [freshAccount(), freshAccount()];
    await syncAll([listing("enable_banking", [account(eb, "Intesa")], [active("Intesa")]),
      listing("truelayer", [account(tl, "Starling")], [active("Starling")])], store(), SYNC, {}, () => NOW);
    await syncAll([listing("enable_banking", [account(eb, "Intesa")], [active("Intesa")])], store(), SYNC, {}, () => NOW);
    expect((await listed())?.filter((id) => [eb, tl].includes(id))).toEqual([eb, tl]);
    expect(await store().coverage(`s-${tl}`)).toBeDefined();
  });

  it("files a reconnected account under its stable ID once, with today's account ID", async () => {
    const [before, after] = [freshAccount(), freshAccount()];
    const stable = (accountId: string) => listing("enable_banking", [account(accountId, "Reconnected Bank")],
      [active("Reconnected Bank")], { storageIds: async () => new Map([[accountId, `stable-${before}`]]) });
    await syncAll([stable(before)], store(), SYNC, {}, () => NOW);
    const history = await store().coverage(`stable-${before}`);
    await syncAll([stable(after)], store(), SYNC, {}, () => NOW);
    // Other tests' accounts may still be listed; this one is listed once, under today's ID.
    expect((await listed())?.filter((id) => [before, after].includes(id))).toEqual([after]);
    // Reconnecting keeps the history.
    expect(await store().coverage(`stable-${before}`)).toEqual({ ...history, syncedAt: NOW });
  });

  it("empties the list when no bank is connected", async () => {
    const none = { listAccounts: async () => { throw new PublicError("none", "setup_required"); } };
    const run = await syncAll([provider("enable_banking", none), provider("truelayer", none)], store(), SYNC, {}, () => NOW);
    expect(await listed()).toEqual([]);
    expect(run.errorCodes).toEqual(["setup_required"]);
  });

  it("reads only the last two weeks unless a full sync is asked for", async () => {
    const accountId = freshAccount();
    await store().save(`s-${accountId}`, { dateFrom: "2026-01-01", dateTo: TODAY }, [], { complete: true, now: NOW });
    const queries: string[] = [];
    const tracking = listing("enable_banking", [account(accountId, "Intesa")], [], {
      listTransactions: async (_id, query) => { queries.push(query.dateFrom!); return { transactions: [] }; },
    });
    await syncAll([tracking], store(), SYNC, {}, () => NOW);
    await syncAll([tracking], store(), { ...SYNC, full: true }, {}, () => NOW);
    expect(queries).toEqual([addDays(TODAY, -14), addDays(TODAY, -730)]);
  });
});

describe("isOwnerRequest", () => {
  const access = (aud: string, identity: Promise<CloudflareAccessIdentity | undefined>): CloudflareAccessContext =>
    ({ aud, getIdentity: () => identity });

  it("lets Access decide alone when nothing is configured", async () => {
    expect(await isOwnerRequest(access("any", Promise.resolve(undefined)), {})).toBe(true);
  });

  it("refuses another Access application", async () => {
    expect(await isOwnerRequest(access("other", Promise.resolve({ email: "me@x.test" })), { ACCESS_AUD: "mine" })).toBe(false);
    expect(await isOwnerRequest(access("mine", Promise.resolve({ email: "me@x.test" })), { ACCESS_AUD: "mine" })).toBe(true);
  });

  it("allows only the owner's email, case-insensitively, and fails closed", async () => {
    const settings = { ACCESS_OWNER_EMAILS: "Me@X.test, partner@x.test" };
    expect(await isOwnerRequest(access("a", Promise.resolve({ email: "me@x.test" })), settings)).toBe(true);
    expect(await isOwnerRequest(access("a", Promise.resolve({ email: "someone@x.test" })), settings)).toBe(false);
    expect(await isOwnerRequest(access("a", Promise.resolve(undefined)), settings)).toBe(false);
    expect(await isOwnerRequest(access("a", Promise.reject(new Error("down"))), settings)).toBe(false);
  });

  it("names who is calling, for the MCP server's requestState", async () => {
    const settings = { ACCESS_OWNER_EMAILS: "Me@X.test" };
    expect(await ownerPrincipal(access("a", Promise.resolve({ email: " ME@x.test " })), settings)).toBe("me@x.test");
    expect(await ownerPrincipal(access("a", Promise.resolve({ email: "someone@x.test" })), settings)).toBeUndefined();
    // Without an owner list: the identity when Access gives one, else the Access application.
    expect(await ownerPrincipal(access("a", Promise.resolve({ email: "me@x.test" })), {})).toBe("me@x.test");
    expect(await ownerPrincipal(access("a", Promise.reject(new Error("down"))), {})).toBe("access:a");
  });
});

describe("a broken stored history fails closed", () => {
  const wrongKey = () => store(OTHER_KEY);

  /** Just what the key check reads through, with its first `failures` reads failing as D1 does when it hiccups. */
  function flakyDb(failures: number): D1Database {
    const db = env.FINANCE_DB as unknown as D1Database;
    const prepare = (sql: string) => ({
      bind: (...values: unknown[]) => ({
        first: () => (failures-- > 0 ? Promise.reject(new Error("D1_ERROR: Network connection lost.")) : db.prepare(sql).bind(...values).first()),
      }),
    });
    return { prepare } as unknown as D1Database;
  }

  it("reads the key check again once when D1 fails for a moment", async () => {
    // The key check row exists, so opening only reads it.
    await store().ready();
    await expect(new TransactionStore(flakyDb(1), KEY).ready()).resolves.toBeUndefined();
    await expect(new TransactionStore(flakyDb(2), KEY).ready()).rejects.toMatchObject({ failure: "database_error" });
  });

  it("refuses a key that is not the one the rows were sealed with", async () => {
    await store().ready();
    await expect(store(OTHER_KEY).ready()).rejects.toMatchObject({ code: "store_unavailable", failure: "key_mismatch" });
    await expect(store(OTHER_KEY).coverage(freshAccount())).rejects.toMatchObject({ failure: "key_mismatch" });
  });

  it("refuses a malformed key", () => {
    expect(() => store(btoa("short"))).toThrow(expect.objectContaining({ failure: "key_invalid" }));
  });

  it("refuses to answer when a stored row does not open", async () => {
    const accountId = freshAccount();
    const savedAt = NOW + 777_002;
    await store().save(accountId, { dateFrom: "2026-11-01", dateTo: TODAY }, [tx(accountId)], { complete: true, now: savedAt });
    // Moving a sealed value to another row breaks its binding to that row.
    await (env.FINANCE_DB as unknown as D1Database)
      .prepare("UPDATE stored_transactions SET row_key = 'moved' || row_key WHERE last_seen_at = ?").bind(savedAt).run();
    await expect(store().read(accountId, { dateFrom: "2026-11-01", dateTo: TODAY }))
      .rejects.toMatchObject({ failure: "row_unreadable" });
  });

  it("fails the whole history read instead of dropping the account", async () => {
    await store().ready();
    await expect(storedData(wrongKey()).analyzed({ dateFrom: "2026-11-01", dateTo: TODAY }))
      .rejects.toMatchObject({ failure: "key_mismatch" });
  });

  it("stops a sync instead of recording the failure as a bank error", async () => {
    const accountId = freshAccount();
    await expect(syncAll([provider("enable_banking", { listAccounts: async () => [account(accountId)] })], wrongKey(), SYNC, {}, () => NOW))
      .rejects.toMatchObject({ failure: "key_mismatch" });
  });
});
