// What Sync now's two MCP paths share: a sync task (./tasks.ts, the Tasks extension) and a
// sync prompt (./sync-prompt.ts, a URL elicitation on the tool call itself). Both show the
// owner the same one-time link as a URL elicitation, follow the same setup records, and end
// with the same result, so a client gets the same answer whichever it takes.
import {
  CLIENT_CAPABILITIES_META_KEY,
  inputRequired,
  type CallToolResult,
  type ClientCapabilities,
  type InputRequest,
  type ServerContext,
} from "@modelcontextprotocol/server";
import type { SyncTask, SyncTaskState } from "../operations";
import { LINK_TTL_MS } from "../setup-flows";

/** The key of the one input request Sync now makes. */
export const OPEN_LINK = "open_sync_link";
export const LINK_MINUTES = LINK_TTL_MS / 60_000;

/** The URL elicitation that shows the owner the Sync now link. */
export function openLinkRequest(link: string): InputRequest {
  return inputRequired.elicitUrl({
    url: link,
    message: `Open this link to sync your banks now. Opening it from your own browser tells the banks you are there, so the sync does not count against their daily limit on background reads. It works once, within ${LINK_MINUTES} minutes.`,
  });
}

/** What finance_setup returns once the sync has run, or did not. */
export function syncResult(state: Extract<SyncTaskState, { status: "completed" }>): CallToolResult {
  if ("outcome" in state) {
    const output = { result: state.outcome };
    // resultType: a 2026-07-28 result carries it, nested in a task or not.
    return { resultType: "complete", content: [{ type: "text", text: JSON.stringify(output) }], structuredContent: output };
  }
  const text = {
    declined: "The owner did not open the Sync now link, so nothing was synced.",
    link_expired: `The Sync now link was not opened within ${LINK_MINUTES} minutes, so nothing was synced. Ask the owner before making another.`,
    failed: `The sync failed (${state.error ?? "unknown error"}). finance_get_status says which banks had problems.`,
  }[state.problem];
  return { resultType: "complete", content: [{ type: "text", text }], isError: true };
}

export function isEnded(state: SyncTaskState): state is Extract<SyncTaskState, { status: "completed" | "cancelled" }> {
  return state.status === "completed" || state.status === "cancelled";
}

/**
 * The capabilities the client declared on this request. 2026-07-28 clients declare them on
 * every request, in its _meta envelope, which the SDK lifts out and types as {}; a 2025-era
 * request has none here, so it never gets a task or a prompt.
 */
export function clientCapabilities(ctx: ServerContext): ClientCapabilities | undefined {
  const envelope = ctx.mcpReq.envelope as Record<string, unknown> | undefined;
  return envelope?.[CLIENT_CAPABILITIES_META_KEY] as ClientCapabilities | undefined;
}

/** What the client declared, by name only: which path a sync took, and why, in the logs. */
export function declaredCapabilities(ctx: ServerContext): Record<string, unknown> {
  const capabilities = clientCapabilities(ctx);
  return {
    capabilities: Object.keys(capabilities ?? {}),
    extensions: Object.keys(capabilities?.extensions ?? {}),
    elicitation: capabilities?.elicitation === undefined ? null : Object.keys(capabilities.elicitation),
  };
}

export function takesUrlElicitations(capabilities: ClientCapabilities | undefined): boolean {
  return capabilities?.elicitation?.url !== undefined;
}

/**
 * A log line about a sync task or prompt, with only the start of the task's ID, to tell runs
 * apart: for a prompt, one per round; for a task, its creation and its end (again on each
 * poll after it ends). A sync call's first line names its path, with what the client
 * declared: "MCP sync task" created, "MCP sync prompt" asked, or "MCP sync link" (logged in
 * ./sync-prompt.ts). Failures have their own lines, with event saying which.
 */
export function logSync(via: "task" | "prompt", event: string, taskId: string, { createdAt, state }: SyncTask, extra: Record<string, unknown> = {}): void {
  console.log(JSON.stringify({
    message: via === "task" ? "MCP sync task" : "MCP sync prompt",
    event,
    ageMs: Date.now() - createdAt,
    status: state.status,
    ...("outcome" in state ? { outcome: state.outcome } : {}),
    ...("problem" in state ? { problem: state.problem } : {}),
    ...extra,
    task: taskId.slice(0, 6),
  }));
}
