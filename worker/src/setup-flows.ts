// Short-lived setup state in D1 (connection_records), so setup works from any interface:
//
// - Flows: a bank authorization in progress. The state sent to the bank names a record that
//   holds what the callback needs (TrueLayer's PKCE verifier, the connection a reconnect
//   replaces, where to land). The callback takes it once. Before, this lived in a cookie,
//   which tied the flow to the browser that pressed Connect on /setup; now an MCP client or
//   an app can start it and any browser that opens the link can finish it.
// - Links: one-time URLs that the MCP tools and the API hand to the owner for the steps
//   that need a person in a browser (logging in at a bank, Sync now with their presence).
//   Only a hash of the token is stored, so the table never holds a usable link.
// - Sync tasks: Sync now as an MCP task or a sync prompt (src/mcp/tasks.ts,
//   src/mcp/sync-prompt.ts), for clients that can show the owner a link and wait for the
//   result. The record holds what the task needs to answer a poll; its link's token is
//   derived from the task ID, so the client can be shown the link again on every poll while
//   neither the task ID nor the link is stored. Whoever uses the link up records what became
//   of it under the run's ID, in a record of its own: the owner opening it (the sync started,
//   or could not start), or a cancel or decline stopping it. The link is used once, so that
//   record has one writer, and nothing that writes the task record can overwrite it.
//
// Flows and links sit behind Cloudflare Access and the owner check like every route, are
// single-use, and expire within minutes; tasks last as long as a sync can. Only the owner
// can create them, and a callback is accepted only for a state this Worker stored.
import { z } from "zod";
import { PublicError } from "./errors";
import { syncTaskEndSchema } from "./operations/operation";
import { countryCodeSchema, providerKeySchema, psuTypeSchema, type ProviderKey } from "./finance";
import { base64UrlEncode, sha256 } from "./lib/crypto";
import type { RecordStore } from "./providers/types";

const FLOW_PREFIX = "setup-flow-v1:";
const LINK_PREFIX = "setup-link-v1:";
const TASK_PREFIX = "setup-task-v1:";
const RUN_PREFIX = "setup-task-run-v1:";
/** Long enough to log in at a bank, including a switch to its app and back. */
export const FLOW_TTL_MS = 15 * 60_000;
/** Long enough to read the link in a chat and open it. */
export const LINK_TTL_MS = 30 * 60_000;
/** The link's time, then as long as a sync may hold its slot (LOCK_TTL_MS in the sync Workflow). */
export const TASK_TTL_MS = LINK_TTL_MS + 2 * 60 * 60_000;
const MAX_PRUNED = 100;

/** Where a finished bank authorization lands: the /setup page, or the slim page for links. */
export type ReturnTo = "setup" | "link";

/** The path a one-time link's token follows. */
export const LINK_PATH = "/link/";

/** Where a step ends, with its query: /setup, or /done, the slim page a one-time link ends on. */
export function landing(returnTo: ReturnTo, query: string): string {
  return `${returnTo === "link" ? "/done" : "/setup"}?${query}`;
}

const flowSchema = z.object({
  provider: providerKeySchema,
  fields: z.array(z.string().max(200)).max(4),
  returnTo: z.enum(["setup", "link"]),
  expiresAt: z.number(),
});

const linkActionSchema = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("connect"),
    provider: providerKeySchema,
    institution: z.string().min(1).max(100).optional(),
    country: countryCodeSchema.optional(),
    psuType: psuTypeSchema.optional(),
    /** The connection a reconnect replaces once the new consent works. */
    replaces: z.string().max(100).optional(),
  }),
  z.object({
    action: z.literal("sync"),
    full: z.boolean(),
    /** For a sync task: the Workflow instance ID the sync starts under, which the task polls. */
    runId: z.string().max(100).optional(),
  }),
]);
export type LinkAction = z.infer<typeof linkActionSchema>;

const linkSchema = z.object({ link: linkActionSchema, expiresAt: z.number() });

const syncTaskSchema = z.object({
  full: z.boolean(),
  /** The Workflow instance ID the link starts the sync under; until then, no such instance. */
  runId: z.string().max(100),
  createdAt: z.number(),
  updatedAt: z.number(),
  linkExpiresAt: z.number(),
  expiresAt: z.number(),
  /** The client showed the owner the link (it accepted the request to open it). */
  accepted: z.literal(true).optional(),
  /** The status last reported, so updatedAt moves when it changes. */
  seen: z.enum(["input_required", "working:link", "working:sync", "completed", "cancelled"]).optional(),
  /** The end state, once reached: it never changes after that. */
  final: syncTaskEndSchema.optional(),
});

/**
 * What became of a sync task's link, written by whoever used it up: the sync it started, the
 * error that stopped the sync starting, or the cancel or decline that stopped the link.
 */
const linkUseSchema = z.union([
  z.object({ startedAt: z.number() }),
  z.object({ error: z.string().max(100) }),
  z.object({ stopped: z.enum(["cancelled", "declined"]) }),
]);
export type LinkUse = z.output<typeof linkUseSchema>;
/** A sync task as stored: everything but its ID and link, which only the client holds. */
export type SyncTaskRecord = z.infer<typeof syncTaskSchema>;

export class SetupFlows {
  constructor(
    private readonly records: RecordStore,
    private readonly now: () => number = Date.now,
  ) {}

  /** Records a bank authorization about to start; returns the state to send to the bank. */
  async start(provider: ProviderKey, fields: string[], returnTo: ReturnTo): Promise<string> {
    await this.prune();
    const state = crypto.randomUUID();
    await this.records.put(`${FLOW_PREFIX}${state}`, JSON.stringify(flowSchema.parse({
      provider, fields, returnTo, expiresAt: this.now() + FLOW_TTL_MS,
    })));
    return state;
  }

  /** The flow a callback's state names, removed so it cannot be used twice. */
  async take(state: string, provider: ProviderKey): Promise<{ fields: string[]; returnTo: ReturnTo }> {
    const parsed = z.uuid().safeParse(state);
    if (!parsed.success) throw invalidState();
    const flow = await this.takeRecord(`${FLOW_PREFIX}${parsed.data}`, flowSchema);
    if (flow === undefined || flow.provider !== provider) throw invalidState();
    return { fields: flow.fields, returnTo: flow.returnTo };
  }

  /** A one-time link token for an action; only its hash is stored. token: a sync task's, from syncTaskLinkToken. */
  async createLink(link: LinkAction, token = base64UrlEncode(crypto.getRandomValues(new Uint8Array(32)))): Promise<{ token: string; expiresAt: string }> {
    await this.prune();
    const expiresAt = this.now() + LINK_TTL_MS;
    await this.records.put(await linkName(token), JSON.stringify(linkSchema.parse({ link, expiresAt })));
    return { token, expiresAt: new Date(expiresAt).toISOString() };
  }

  /** The action a link token stands for, used up by reading it; undefined when unknown, used or expired. */
  async useLink(token: string): Promise<LinkAction | undefined> {
    if (!TOKEN.test(token)) return undefined;
    return (await this.takeRecord(await linkName(token), linkSchema))?.link;
  }

  /**
   * A new sync task and its link, which starts the sync under runId; returns the task ID.
   * The link's token comes from the task ID (syncTaskLinkToken).
   */
  async createSyncTask(full: boolean, runId: string): Promise<{ taskId: string; task: SyncTaskRecord }> {
    const taskId = base64UrlEncode(crypto.getRandomValues(new Uint8Array(32)));
    const { expiresAt } = await this.createLink({ action: "sync", full, runId }, await syncTaskLinkToken(taskId));
    const now = this.now();
    const task = syncTaskSchema.parse({ full, runId, createdAt: now, updatedAt: now, linkExpiresAt: Date.parse(expiresAt), expiresAt: now + TASK_TTL_MS });
    await this.records.put(await taskName(taskId), JSON.stringify(task));
    return { taskId, task };
  }

  /** A sync task; undefined when unknown, unreadable or expired. */
  async syncTask(taskId: string): Promise<SyncTaskRecord | undefined> {
    if (!TOKEN.test(taskId)) return undefined;
    const task = readRecord(await this.records.get(await taskName(taskId)), syncTaskSchema, TASK_PREFIX);
    return task !== undefined && task.expiresAt > this.now() ? task : undefined;
  }

  /**
   * Records what a poll found: the status it saw, and the end state once reached. Returns the
   * task as stored, undefined when it is gone. A task that has ended stays as it ended.
   */
  async updateSyncTask(taskId: string, change: { seen: NonNullable<SyncTaskRecord["seen"]>; final?: SyncTaskRecord["final"] }): Promise<SyncTaskRecord | undefined> {
    return this.changeSyncTask(taskId, change);
  }

  /** Records that the client showed the owner the link. False when the task is gone. */
  async acceptSyncTask(taskId: string): Promise<boolean> {
    return await this.changeSyncTask(taskId, { accepted: true }) !== undefined;
  }

  /**
   * Stops a sync task's link, for a cancel or a decline: true when this took the link, false
   * when it was already used (the owner opened it first) or has expired, or the task is gone.
   */
  async stopSyncTask(taskId: string, stopped: "cancelled" | "declined"): Promise<boolean> {
    const task = await this.syncTask(taskId);
    if (task === undefined || task.final !== undefined) return false;
    if (await this.useLink(await syncTaskLinkToken(taskId)) === undefined) return false;
    await this.recordLinkUse(task.runId, { stopped });
    return true;
  }

  /** Records what became of a task's link, under the run's ID (see the file header). */
  async recordLinkUse(runId: string, use: LinkUse): Promise<void> {
    await this.records.put(`${RUN_PREFIX}${runId}`, JSON.stringify({ ...linkUseSchema.parse(use), expiresAt: this.now() + TASK_TTL_MS }));
  }

  /** What became of a task's link; undefined until it is used, or when that was not recorded. */
  async linkUse(runId: string): Promise<LinkUse | undefined> {
    return readRecord(await this.records.get(`${RUN_PREFIX}${runId}`), linkUseSchema, RUN_PREFIX);
  }

  private async changeSyncTask(taskId: string, change: Partial<Pick<SyncTaskRecord, "accepted" | "seen" | "final">>): Promise<SyncTaskRecord | undefined> {
    const task = await this.syncTask(taskId);
    if (task === undefined) return undefined;
    if (task.final !== undefined) return task;
    const updated = syncTaskSchema.parse({ ...task, ...change, updatedAt: this.now() });
    await this.records.put(await taskName(taskId), JSON.stringify(updated));
    return updated;
  }

  /** A single-use record, removed as it is read; undefined when missing, malformed or expired. */
  private async takeRecord<T extends { expiresAt: number }>(name: string, schema: z.ZodType<T>): Promise<T | undefined> {
    // Taken in one step, so a double-tapped link or a replayed callback is used once.
    const value = await this.records.take(name);
    if (value === null) return undefined;
    const record = readRecord(value, schema, name.slice(0, name.indexOf(":") + 1));
    if (record === undefined) return undefined;
    return record.expiresAt > this.now() ? record : undefined;
  }

  /** Removes expired flows, links and tasks, so abandoned ones do not pile up. */
  private async prune(): Promise<void> {
    const now = this.now();
    const listed = await Promise.all([FLOW_PREFIX, LINK_PREFIX, TASK_PREFIX, RUN_PREFIX].map((prefix) => this.records.list(prefix, MAX_PRUNED)));
    const expired = listed.flat().filter(({ value }) => {
      const expiresAt = (parseJson(value) as { expiresAt?: unknown } | undefined)?.expiresAt;
      return typeof expiresAt !== "number" || expiresAt <= now;
    });
    await Promise.all(expired.map(({ name }) => this.records.delete(name)));
  }
}

export function invalidState(): PublicError {
  return new PublicError("This bank authorization is unknown, used or expired. Start again.", "invalid_state");
}

async function linkName(token: string): Promise<string> {
  return `${LINK_PREFIX}${base64UrlEncode(await sha256(token))}`;
}

/** 32 random bytes, base64url: a link token or a task ID. */
const TOKEN = /^[A-Za-z0-9_-]{43}$/;

async function taskName(taskId: string): Promise<string> {
  return `${TASK_PREFIX}${base64UrlEncode(await sha256(taskId))}`;
}

/** A sync task's link token: from its ID, so a poll can show the link again without it being stored. */
export async function syncTaskLinkToken(taskId: string): Promise<string> {
  return base64UrlEncode(await sha256(`sync-task-link\u0000${taskId}`));
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/**
 * A stored record read with its schema; undefined when missing or unreadable. Unreadable is
 * logged: not an expiry, but a record this code cannot read, as after a change to its shape.
 */
function readRecord<T>(value: string | null, schema: z.ZodType<T>, prefix: string): T | undefined {
  if (value === null) return undefined;
  const record = schema.safeParse(parseJson(value));
  if (record.success) return record.data;
  console.warn(JSON.stringify({ message: "Setup record unreadable", prefix }));
  return undefined;
}
