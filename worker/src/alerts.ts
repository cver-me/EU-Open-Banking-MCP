// Emails the owner when something needs attention, through Cloudflare Email Sending. The
// binding is locked to one recipient and one sender (deployment.ts). Messages say
// what is wrong and where to fix it: codes, counts and bank names, never amounts, payees,
// account IDs or anything read from a bank. Each problem is mailed at most once per
// window (a marker in D1's store_meta), so a broken store does not send a message per request.
import type { ConnectionStatus } from "./finance";
import { configured } from "./lib/owner";
import { describeError, type StoreFailure } from "./store/errors";
import type { StoredView, SyncRun } from "./store/transaction-store";

export interface AlertEnv {
  ALERT_EMAIL?: unknown;
  ALERT_EMAIL_TO?: unknown;
  ALERT_EMAIL_FROM?: unknown;
  /** The /setup page, linked from every message. */
  ALERT_LINK?: unknown;
  /** Holds the markers; while it cannot be reached, markers are kept in memory. */
  FINANCE_DB?: unknown;
}

export interface Alert {
  /** Identifies the problem; the same key is mailed at most once per window. */
  key: string;
  subject: string;
  lines: string[];
  repeatAfterHours?: number;
}

export type AlertResult = "sent" | "throttled" | "not_configured" | "failed";

const MARKER_PREFIX = "alert:";
const DEFAULT_REPEAT_HOURS = 24;
/** Markers for when D1 is down (often the very problem being mailed): this isolate only. */
const inMemory = new Map<string, number>();

/** The problem without its details (for logs): "connections", not the bank it names. */
function alertType(alert: Alert): string {
  return alert.key.split(":")[0] ?? alert.key;
}

async function sha256(value: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)));
  return [...digest].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** Takes the marker unless it is still running; false when the problem was mailed within its window. */
async function mark(db: D1Database | undefined, marker: string, now: number, until: number): Promise<boolean> {
  if (db !== undefined) {
    try {
      const taken = await db
        .prepare(
          `INSERT INTO store_meta (name, value) VALUES (?1, ?2)
           ON CONFLICT (name) DO UPDATE SET value = excluded.value WHERE CAST(store_meta.value AS INTEGER) <= ?3
           RETURNING name`,
        )
        .bind(marker, String(until), now)
        .first();
      return taken !== null;
    } catch (error) {
      // D1 is unreachable: fall back to this isolate's memory.
      console.warn(JSON.stringify({ message: "Alert marker not stored, kept in memory", ...describeError(error) }));
    }
  }
  if ((inMemory.get(marker) ?? 0) > now) return false;
  inMemory.set(marker, until);
  return true;
}

/** Sends `alert` unless the same problem was mailed within its window. Never throws. */
export async function sendAlert(env: AlertEnv, alert: Alert): Promise<AlertResult> {
  const binding = env.ALERT_EMAIL as SendEmail | undefined;
  const to = configured(env.ALERT_EMAIL_TO);
  const from = configured(env.ALERT_EMAIL_FROM);
  if (binding === undefined || typeof binding.send !== "function" || to === undefined || from === undefined) {
    console.error(JSON.stringify({ message: "Alert not sent: email is not configured", alert: alertType(alert) }));
    return "not_configured";
  }
  // Hashed: alert keys can name banks, which are never readable in D1.
  const marker = MARKER_PREFIX + await sha256(alert.key);
  const repeatAfterHours = alert.repeatAfterHours ?? DEFAULT_REPEAT_HOURS;
  const db = env.FINANCE_DB as D1Database | undefined;
  try {
    // Marked before sending, so concurrent requests hitting the same problem send one message.
    const now = Date.now();
    if (!(await mark(db, marker, now, now + repeatAfterHours * 3_600_000))) return "throttled";
    const link = configured(env.ALERT_LINK);
    await binding.send({
      to,
      from,
      subject: `[finance] ${alert.subject}`,
      text: [...alert.lines, "", ...(link === undefined ? [] : [`Open ${link} for details.`]),
        "This message was sent by your finance Worker."].join("\n"),
    });
    console.log(JSON.stringify({ message: "Alert sent", alert: alertType(alert) }));
    return "sent";
  } catch (error) {
    // Unmarked again, so the next occurrence tries to send.
    inMemory.delete(marker);
    await db?.prepare("DELETE FROM store_meta WHERE name = ?").bind(marker).run().catch((unmark: unknown) => {
      // Still marked: this problem's alerts wait out their window.
      console.warn(JSON.stringify({ message: "Alert marker not removed", alert: alertType(alert), ...describeError(unmark) }));
    });
    console.error(JSON.stringify({ message: "Alert email failed", alert: alertType(alert), ...describeError(error) }));
    return "failed";
  }
}

export function storeUnavailableAlert(failure: StoreFailure): Alert {
  return {
    key: `store_unavailable:${failure}`,
    subject: `Stored history unavailable (${failure}): bank data is switched off`,
    lines: [
      `The stored transaction history cannot be used (${failure}).`,
      "Until it is fixed, the MCP tools, Sync now and the scheduled sync refuse to run, so nothing is served from the banks without it.",
    ],
  };
}

/** How long an account may go without a successful sync before the owner hears about it. */
export const STALE_AFTER_HOURS = 24;

/** An account in the account list that has not been read for over STALE_AFTER_HOURS, or never. */
export interface StaleAccount {
  accountId: string;
  institution: string;
  /** Unix milliseconds; absent when the account was never synced. */
  syncedAt?: number;
}

/**
 * The accounts behind: not read for over STALE_AFTER_HOURS, or never. A bank that allows fewer
 * reads a day is read less often but still within the window, so it is not listed. The alert
 * email and finance_get_status both use this, so they always agree.
 */
export function staleAccounts({ directory, coverage }: Pick<StoredView, "directory" | "coverage">, now: number): StaleAccount[] {
  const staleBefore = now - STALE_AFTER_HOURS * 3_600_000;
  return (directory?.accounts ?? []).flatMap(({ storageId, account }) => {
    const syncedAt = coverage.get(storageId)?.syncedAt;
    if (syncedAt !== undefined && syncedAt >= staleBefore) return [];
    return [{ accountId: account.accountId, institution: account.institution, ...(syncedAt === undefined ? {} : { syncedAt }) }];
  });
}

/**
 * An alert for the stale accounts (see staleAccounts).
 * A missed run alone is no news: a bank's daily rate limit, for example, clears by the next
 * day and the history catches up then. Bank names only, never amounts or account details.
 */
export function staleAlert(stale: ReadonlyArray<{ institution: string; syncedAt?: number }>, run: SyncRun): Alert | undefined {
  if (stale.length === 0) return undefined;
  return {
    key: `stale:${[...new Set(stale.map(({ institution }) => institution))].sort().join(",")}`,
    subject: `${stale.length} account(s) not synced for over ${STALE_AFTER_HOURS} hours`,
    lines: [
      ...stale.map(({ institution, syncedAt }) => `${institution}: ${syncedAt === undefined
        ? "never synced"
        : `last synced ${new Date(syncedAt).toISOString().slice(0, 16).replace("T", " ")} UTC`}`),
      ...(run.errorCodes.length === 0 ? [] : [`Error codes in the latest sync: ${run.errorCodes.join(", ")}.`]),
      "A bank rate limit clears by itself; anything else may need you to reconnect the bank.",
    ],
  };
}

export function syncFailedAlert(errorType: string): Alert {
  return {
    key: `sync_failed:${errorType}`,
    subject: "Scheduled sync failed",
    lines: [`The scheduled sync stopped with an error (${errorType}). Banks it synced before stopping are saved.`],
  };
}

/**
 * Payee categories that stopped being decided, or stored decisions that no longer open. A rate
 * limit (429) clears by itself and an unusable store has its own alert, so neither is mailed.
 */
export function categoriesAlert(
  result: { stoppedBy?: string; unreadableDecisions: number } | undefined,
  failure: string | undefined,
): Alert | undefined {
  const lines = [
    ...(failure === undefined ? [] : [`Deciding payee categories failed (${failure}); new payees stay uncategorised until it works.`]),
    ...(result?.stoppedBy === "gateway_refused:402"
      ? ["The AI Gateway refused a call: out of credit. New payees stay uncategorised until credit is added."] : []),
    ...(result === undefined || result.unreadableDecisions === 0 ? [] : [
      `${result.unreadableDecisions} stored payee decision(s) could not be read and were left out. If your own categories or merges are among them, the model will decide those payees again; the Worker logs name the tables.`,
    ]),
  ];
  if (lines.length === 0) return undefined;
  return {
    key: `categories:${failure ?? ""}:${result?.stoppedBy ?? ""}:${(result?.unreadableDecisions ?? 0) > 0}`,
    subject: "Payee categories need attention",
    lines,
    repeatAfterHours: 3 * 24,
  };
}

/** Connections that will stop or have stopped giving data. Expiring ones repeat weekly, the rest daily. */
export function connectionsAlert(connections: readonly ConnectionStatus[]): Alert | undefined {
  const attention = connections.filter(({ state }) => state !== "active");
  if (attention.length === 0) return undefined;
  const describe = ({ institution, provider, state, consentExpiresAt }: ConnectionStatus) =>
    `${institution ?? provider}: ${state}${consentExpiresAt === undefined ? "" : ` (consent ends ${consentExpiresAt.slice(0, 10)})`}`;
  const onlyExpiring = attention.every(({ state }) => state === "expiring_soon");
  return {
    key: `connections:${attention.map(({ provider, institution, state }) => `${provider}/${institution ?? ""}/${state}`).sort().join(",")}`,
    subject: onlyExpiring ? "A bank connection expires soon" : "A bank connection needs you",
    lines: [
      ...attention.map(describe),
      "Reconnect it on the setup page. Expired connections give no new data, so the stored history stops growing for those accounts.",
    ],
    repeatAfterHours: onlyExpiring ? 7 * 24 : DEFAULT_REPEAT_HOURS,
  };
}

/** True when alert email has its binding, recipient and sender. */
export function alertsConfigured(env: AlertEnv): boolean {
  return env.ALERT_EMAIL !== undefined && configured(env.ALERT_EMAIL_TO) !== undefined && configured(env.ALERT_EMAIL_FROM) !== undefined;
}

/** The alerts part of /setup. */
export function alertSection(env: AlertEnv): string {
  return `<h2>Alerts</h2>
<p>${alertsConfigured(env) ? "Problems are emailed to the owner, at most once a day per problem." : "Alert email is not configured."}</p>`;
}

export function configurationAlert(): Alert {
  return {
    key: "configuration_invalid",
    subject: "Worker configuration is invalid",
    lines: ["A provider's secrets are incomplete or invalid, so the Worker refuses every request. Check the Worker secrets."],
  };
}
