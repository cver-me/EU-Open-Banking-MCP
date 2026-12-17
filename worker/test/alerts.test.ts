import { createExecutionContext, env, waitOnExecutionContext } from "cloudflare:test";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { categoriesAlert, connectionsAlert, sendAlert, staleAlert, storeUnavailableAlert, type AlertEnv } from "../src/alerts";
import worker from "../src/index";

let sent: Array<{ to: string; from: string; subject: string; text: string }>;
let sender: { send: ReturnType<typeof vi.fn> };
let alertCounter = 0;

beforeEach(() => {
  sent = [];
  sender = { send: vi.fn(async (message) => { sent.push(message); return { messageId: "m-1" }; }) };
});

const alertEnv = (overrides: Partial<AlertEnv> = {}): AlertEnv => ({
  ALERT_EMAIL: sender,
  ALERT_EMAIL_TO: "owner@x.test",
  ALERT_EMAIL_FROM: "alerts@finance.x.test",
  ALERT_LINK: "https://finance.test/setup",
  FINANCE_DB: env.FINANCE_DB,
  ...overrides,
});
const uniqueAlert = () => ({ key: `test:${Date.now()}:${(alertCounter += 1)}`, subject: "Something broke", lines: ["details"] });

describe("sendAlert", () => {
  it("mails once, then stays quiet for the same problem", async () => {
    const alert = uniqueAlert();
    expect(await sendAlert(alertEnv(), alert)).toBe("sent");
    expect(await sendAlert(alertEnv(), alert)).toBe("throttled");
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ to: "owner@x.test", from: "alerts@finance.x.test", subject: "[finance] Something broke" });
    expect(sent[0]?.text).toContain("Open https://finance.test/setup for details.");
  });

  it("keeps bank names out of D1", async () => {
    const alert = { key: `connections:enable_banking/Named Bank ${Date.now()}/expired`, subject: "Reconnect", lines: ["x"] };
    expect(await sendAlert(alertEnv(), alert)).toBe("sent");
    const names = await env.FINANCE_DB.prepare("SELECT name FROM store_meta WHERE name LIKE 'alert:%'").all<{ name: string }>();
    expect(names.results.some(({ name }) => name.includes("Named Bank"))).toBe(false);
  });

  it("tries again next time when sending failed", async () => {
    const alert = uniqueAlert();
    sender.send.mockRejectedValueOnce(new Error("domain not verified"));
    expect(await sendAlert(alertEnv(), alert)).toBe("failed");
    expect(await sendAlert(alertEnv(), alert)).toBe("sent");
  });

  it("reports that email is not configured instead of throwing", async () => {
    expect(await sendAlert(alertEnv({ ALERT_EMAIL: undefined }), uniqueAlert())).toBe("not_configured");
    expect(await sendAlert(alertEnv({ ALERT_EMAIL_TO: "" }), uniqueAlert())).toBe("not_configured");
  });
});

describe("alert contents", () => {
  it("mails categorising that failed, ran out of credit or left the owner's decisions out, never a rate limit", () => {
    expect(categoriesAlert({ unreadableDecisions: 0 }, undefined)).toBeUndefined();
    expect(categoriesAlert({ stoppedBy: "gateway_refused:429", unreadableDecisions: 0 }, undefined)).toBeUndefined();
    expect(categoriesAlert({ stoppedBy: "gateway_refused:402", unreadableDecisions: 0 }, undefined)?.lines).toEqual([
      "The AI Gateway refused a call: out of credit. New payees stay uncategorised until credit is added.",
    ]);
    const both = categoriesAlert({ unreadableDecisions: 3 }, "TypeError");
    expect(both?.lines).toHaveLength(2);
    expect(both?.lines[1]).toContain("3 stored payee decision(s) could not be read");
    expect(categoriesAlert(undefined, "TypeError")?.lines[0]).toContain("failed (TypeError)");
  });

  it("names accounts not synced for over a day, with codes only", () => {
    const run = { startedAt: 1, finishedAt: 2, trigger: "scheduled" as const, accountsSynced: 6, accountsFailed: 1, accountsDeferred: 0,
      transactionsSaved: 40, errorCodes: ["aspsp_rate_limited"] };
    const alert = staleAlert([{ institution: "Intesa Sanpaolo", syncedAt: Date.parse("2026-11-29T11:20:00Z") }, { institution: "New Bank" }], run);
    expect(alert?.subject).toBe("2 account(s) not synced for over 24 hours");
    expect(alert?.lines).toContain("Intesa Sanpaolo: last synced 2026-11-29 11:20 UTC");
    expect(alert?.lines).toContain("New Bank: never synced");
    expect(alert?.lines.join("\n")).toContain("aspsp_rate_limited");
    expect(staleAlert([], run)).toBeUndefined();
  });

  it("names connections that need the owner, repeating weekly when they only expire soon", () => {
    const expiring = connectionsAlert([
      { provider: "enable_banking", institution: "Intesa Sanpaolo", state: "expiring_soon", consentExpiresAt: "2027-02-19T15:46:32Z" },
      { provider: "truelayer", institution: "Starling", state: "active" },
    ]);
    expect(expiring?.lines[0]).toBe("Intesa Sanpaolo: expiring_soon (consent ends 2027-02-19)");
    expect(expiring?.repeatAfterHours).toBe(168);
    const expired = connectionsAlert([{ provider: "truelayer", institution: "Starling", state: "expired" }]);
    expect(expired?.repeatAfterHours).toBe(24);
    expect(connectionsAlert([{ provider: "truelayer", state: "active" }])).toBeUndefined();
  });
});

describe("the Worker alerts the owner", () => {
  const OTHER_KEY = btoa(String.fromCharCode(...new Uint8Array(32).fill(5)));
  const withAlerts = (overrides: Record<string, unknown> = {}) =>
    ({ ...env, ...alertEnv(), ...overrides }) as unknown as Env;

  function authenticated(): ExecutionContext {
    const ctx = createExecutionContext();
    Object.defineProperty(ctx, "access", { value: { aud: "a", getIdentity: async () => ({ email: "owner@x.test" }) } });
    return ctx;
  }

  it("when a request finds the stored history broken", async () => {
    // The real key first, so the key check is recorded; then a different key.
    await worker.fetch(new Request("https://finance.test/setup") as never, withAlerts(), authenticated());
    const ctx = authenticated();
    const response = await worker.fetch(new Request("https://finance.test/sync", { method: "POST", headers: { Origin: "https://finance.test" } }) as never,
      withAlerts({ STORE_ENCRYPTION_KEY: OTHER_KEY }), ctx);
    await waitOnExecutionContext(ctx);
    expect(response.status).toBe(503);
    expect(sent.map(({ subject }) => subject)).toContain(`[finance] ${storeUnavailableAlert("key_mismatch").subject}`);
  });

  /** The database, with its first `failures` reads failing as D1 does for a moment. */
  function flakyDatabase(failures: number): D1Database {
    const db = env.FINANCE_DB as D1Database;
    let left = failures;
    const fail = <T>(read: () => Promise<T>) => async () => {
      if (left > 0) { left -= 1; throw new Error("D1_ERROR: Network connection lost."); }
      return read();
    };
    const failing = <S extends D1PreparedStatement>(statement: S): S => {
      const first = statement.first.bind(statement);
      const bind = statement.bind.bind(statement);
      return Object.assign(statement, {
        first: fail(first as () => Promise<unknown>),
        bind: (...values: unknown[]) => failing(bind(...values)),
      });
    };
    // D1's methods use private fields, so each is called on the real database.
    return new Proxy(db, {
      get(target, name) {
        if (name === "prepare") return (query: string) => failing(target.prepare(query));
        const value = Reflect.get(target, name, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
  }

  it("not when opening the store fails for a moment: the request opens it again", async () => {
    // The key check reads twice before it gives up, so this fails one whole opening.
    const ctx = authenticated();
    const response = await worker.fetch(new Request("https://finance.test/api/v1/accounts") as never, withAlerts({ FINANCE_DB: flakyDatabase(2) }), ctx);
    await waitOnExecutionContext(ctx);
    // Past the store: this test database has no sync yet.
    expect(await response.json()).toMatchObject({ error: "not_synced" });
    expect(sent).toHaveLength(0);
  });

  it("not for a database error on one request, which a lasting one fails the scheduled sync for", async () => {
    const ctx = authenticated();
    const response = await worker.fetch(new Request("https://finance.test/api/v1/accounts") as never, withAlerts({ FINANCE_DB: flakyDatabase(100) }), ctx);
    await waitOnExecutionContext(ctx);
    expect(response.status).toBe(503);
    expect(await response.text()).toContain("database_error");
    expect(sent).toHaveLength(0);
  });

  it("says on /setup whether problems are emailed", async () => {
    const page = await (await worker.fetch(new Request("https://finance.test/setup") as never, withAlerts(), authenticated())).text();
    expect(page).toContain("Problems are emailed to the owner");
    expect(page).not.toContain("/alerts/test");
  });

});
