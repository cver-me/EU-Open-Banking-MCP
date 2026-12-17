// One thing the Worker can answer or change, defined once and served by every interface:
// the MCP tools (src/mcp/) and the JSON API (src/api/) both take these as they are, so the
// two always validate the same input and return the same answer.
import { z } from "zod";
import type { PsuContext } from "../lib/psu";
import type { InstitutionFilter, SetupConnection } from "../providers/types";
import type { FinanceData } from "../store/stored-reads";
import type { SyncState } from "../store/sync-workflow";
import type { connectInputSchema, connectResultSchema, setupLinkSchema, setupStatusSchema } from "./setup";

/** What an operation can use. */
export interface OperationContext {
  /** The stored history. Its reads fail with store_unavailable when the store cannot be used. */
  data: FinanceData;
  setup: SetupActions;
}

/** Bank connections, syncing and the Worker's state: what /setup does, for any interface. */
export interface SetupActions {
  status(): Promise<SetupStatus>;
  /**
   * Every connection, read live from the providers; one provider failing is listed in errors,
   * by the banks it covers (its label) and its error code.
   */
  connections(): Promise<{ connections: SetupConnection[]; errors: Array<{ banks: string; code: string }> }>;
  /**
   * The banks that can be connected in a country, by exact name; with query, those whose name
   * contains it (any case). not_supported where the owner picks the bank on the provider's page.
   */
  banks(filter: InstitutionFilter & { query?: string | undefined }): Promise<string[]>;
  /**
   * A one-time link to connect a bank, through the provider for its country; or, when the
   * name fits more than one bank, those banks.
   */
  connect(request: ConnectRequest): Promise<ConnectResult>;
  /** A one-time link to renew a connection, through the provider that holds it. unknown_session when none does. */
  renewLink(connectionId: string): Promise<SetupLink>;
  /** Removes a connection at the provider that holds it. unknown_session when none does. */
  removeConnection(connectionId: string): Promise<void>;
  /** A one-time link that starts Sync now from the owner's browser, so the banks see them present. */
  syncLink(full: boolean): Promise<SetupLink>;
  /**
   * Starts Sync now for a request the owner made in person (their browser, or an app they are
   * using), with that request's PSU context; returns the run's ID. store_unavailable when the
   * stored history cannot be used.
   */
  startSync(psu: PsuContext, full: boolean): Promise<string>;
  /** Where a Sync now run is. */
  syncState(id: string): Promise<SyncState>;
  /**
   * Does the step a one-time link stands for, in the owner's browser (PSU context psu), and
   * returns where to send it: the bank's authorization, or the Sync now progress page.
   * Undefined when the link expired or was used. Errors as for the step itself, so invalid
   * provider secrets are configuration_invalid.
   */
  followLink(token: string, psu: PsuContext): Promise<{ redirect: string } | undefined>;
  /**
   * Sync now that follows the sync to its end, for the MCP task and the sync prompt
   * (src/mcp/tasks.ts, src/mcp/sync-prompt.ts): a task that asks the owner to open a one-time
   * link, then follows the sync the link starts. store_unavailable when the stored history
   * cannot be used.
   */
  syncTask(full: boolean): Promise<{ taskId: string } & SyncTask>;
  /** Where a sync task is; undefined when it is unknown or expired. */
  syncTaskState(taskId: string): Promise<SyncTask | undefined>;
  /**
   * The client's answer to the request to open the link. A decline or cancel stops the link,
   * unless it was opened first. False when the task is unknown.
   */
  answerSyncTask(taskId: string, answer: "accept" | "decline" | "cancel"): Promise<boolean>;
  /**
   * Stops the task while its link is unused; a link opened first wins, and the sync it
   * started runs on. False when the task is unknown.
   */
  cancelSyncTask(taskId: string): Promise<boolean>;
}

/** A sync task, with its times in epoch milliseconds. */
export interface SyncTask {
  createdAt: number;
  updatedAt: number;
  expiresAt: number;
  state: SyncTaskState;
}

/** How a sync that ran ends: it synced, or found another one running and left it to it. */
export const SYNC_OUTCOMES = ["synced", "already_syncing"] as const;

/**
 * How a sync task ends, as it is stored once reached and never changes after: the sync ran
 * (outcome), did not run or not to the end (problem: the owner declined the link, did not open
 * it in time, or the sync failed, error saying why), or the client cancelled the task.
 */
export const syncTaskEndSchema = z.union([
  z.object({ status: z.literal("completed"), outcome: z.enum(SYNC_OUTCOMES) }),
  z.object({ status: z.literal("completed"), problem: z.enum(["declined", "link_expired", "failed"]), error: z.string().max(100).optional() }),
  z.object({ status: z.literal("cancelled") }),
]);
export type SyncTaskEnd = z.output<typeof syncTaskEndSchema>;

/**
 * Where a sync task is. input_required: waiting for the owner to be shown the link;
 * working: waiting for them to open it, or for the sync; then its end (SyncTaskEnd).
 */
export type SyncTaskState =
  | { status: "input_required"; link: string }
  | { status: "working"; waitingFor: "link" | "sync" }
  | SyncTaskEnd;

export type SetupStatus = z.output<typeof setupStatusSchema>;
export type SetupLink = z.output<typeof setupLinkSchema>;
export type ConnectRequest = z.output<typeof connectInputSchema>;
export type ConnectResult = z.output<typeof connectResultSchema>;

export interface Operation<
  I extends z.ZodObject = z.ZodObject, O extends z.ZodObject = z.ZodObject, N extends string = string, M extends z.ZodObject = z.ZodObject,
> {
  /** The MCP tool name; the API names the operation it serves by it too. */
  readonly name: N;
  readonly title: string;
  readonly description: string;
  readonly input: I;
  /** The input as MCP clients see it, where it must be smaller than the app's (a lower limit). */
  readonly mcpInput?: z.ZodObject;
  readonly output: O;
  /**
   * The output as models read it through MCP, where the app's answer repeats itself
   * (./model-answers.ts): its schema, built on `output` so a field added there is described
   * here too, and how an answer to `input` becomes it, checked against that schema.
   */
  readonly mcpOutput?: {
    readonly schema: M;
    shape(output: z.input<O>, input: z.output<I>): z.input<M>;
  };
  /**
   * What the operation changes; absent when it only reads. writes: stored data that can be
   * set again with the same result (a category). creates: something new on every call (a
   * one-time link). destructive: something that cannot be undone.
   */
  readonly effect?: "writes" | "creates" | "destructive";
  /** Runs on validated input. A PublicError is the caller's mistake or a known state, with a code. */
  run(context: OperationContext, input: z.output<I>): Promise<z.input<O>>;
}

/** Defines an operation with its input and result typed from its schemas, and its name kept literal. */
export function operation<I extends z.ZodObject, O extends z.ZodObject, const N extends string, M extends z.ZodObject = z.ZodObject>(
  definition: Operation<I, O, N, M>,
): Operation<I, O, N, M> {
  return definition;
}
