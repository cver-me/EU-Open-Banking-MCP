// Sync now as a URL elicitation on the tool call itself (multi round-trip requests,
// 2026-07-28), for a client that takes URL elicitations but not tasks, such as claude.ai.
// A client that takes tasks gets ./tasks.ts instead (its middleware answers first), and any
// other client the link in the result, as before.
//
//   tools/call finance_setup sync
//     → input_required: open the link (inputRequests), and requestState
//   the client shows the owner the link and, once they answer, retries the call with their
//   answer and the requestState
//     → waits up to ROUND_MS for the sync to end, then the result; or input_required again:
//       with the requestState alone while the sync or the owner is still on the way, or
//       with the link again when the retry did not answer it
//
// The state is the same sync task record as ./tasks.ts uses (SetupActions.syncTask...): the
// link, its expiry and the owner's answer follow the same rules either way. requestState
// names that record. It is signed with the SDK's HMAC codec and bound to the caller and this
// method, with an expiry, as the spec asks (basic/patterns/mrtr, server requirements 4-5);
// the SDK checks it before the tool runs and refuses a forged, altered or expired one as
// invalid params; one signed for another call is refused here, as an error result. The
// codec signs and does not encrypt: the payload's task ID yields the link the client was
// already shown, which opens nothing without the owner's Access login.
import {
  createRequestStateCodec,
  inputRequired,
  inputResponse,
  type CallToolResult,
  type InputRequiredResult,
  type RequestStateCodec,
  type ServerContext,
} from "@modelcontextprotocol/server";
import { errorMessage } from "../errors";
import type { SetupActions, SyncTask } from "../operations";
import { LINK_TTL_MS } from "../setup-flows";
import { errorFields } from "./common";
import { clientCapabilities, declaredCapabilities, isEnded, logSync, OPEN_LINK, openLinkRequest, syncResult, takesUrlElicitations } from "./sync-link";

/** How long one retried call waits for the sync before asking the client to retry again. */
export const ROUND_MS = 20_000;
const CHECK_EVERY_MS = 1_000;
/** How long a requestState is accepted: the link's lifetime, and five minutes to answer it. */
const STATE_TTL_MS = LINK_TTL_MS + 5 * 60_000;

/** What requestState carries: the sync task, and the call it answers (spec: the originating request). */
export interface SyncPromptState {
  tool: "finance_setup";
  action: "sync";
  full: boolean;
  taskId: string;
}

export type SyncPromptCodec = RequestStateCodec<SyncPromptState>;

/**
 * The requestState codec: HMAC-signed with a key derived from the Worker's secret, bound to
 * the caller (ownerPrincipal: the owner's Access email, or the Access application when no
 * owner list is set) and the method. Its expiry is short, as the spec asks: long enough for
 * the owner to answer the link (its lifetime, plus a margin), and each round mints a new one.
 * A retry after that is refused by the SDK as invalid params.
 */
export function syncPromptCodec(key: Uint8Array, principal: string): SyncPromptCodec {
  return createRequestStateCodec<SyncPromptState>({
    key,
    ttlSeconds: STATE_TTL_MS / 1000,
    bind: (ctx) => `${principal}\0${ctx.mcpReq.method}`,
  });
}

/**
 * finance_setup's sync as a prompt: undefined when this call is not one to prompt for (not a
 * sync, or a client without URL elicitations), so the tool runs as before. What fails is
 * logged and comes back as an error result, as for any tool call.
 */
export async function syncPrompt(
  setup: SetupActions,
  codec: SyncPromptCodec,
  args: { action: string; full?: boolean | undefined },
  ctx: ServerContext,
): Promise<CallToolResult | InputRequiredResult | undefined> {
  if (args.action !== "sync") return undefined;
  try {
    return await promptRound(setup, codec, args.full ?? false, ctx);
  } catch (error) {
    console.log(JSON.stringify({ message: "MCP sync prompt", event: "failed", ...errorFields(error) }));
    return { content: [{ type: "text", text: errorMessage(error) }], isError: true };
  }
}

async function promptRound(setup: SetupActions, codec: SyncPromptCodec, full: boolean, ctx: ServerContext): Promise<CallToolResult | InputRequiredResult | undefined> {
  // The SDK has verified it (ServerOptions.requestState.verify) before the tool runs.
  const state = ctx.mcpReq.requestState<SyncPromptState>();
  if (state === undefined) {
    if (!takesUrlElicitations(clientCapabilities(ctx))) {
      console.log(JSON.stringify({ message: "MCP sync link", ...declaredCapabilities(ctx) }));
      return undefined;
    }
    const { taskId, ...task } = await setup.syncTask(full);
    if (task.state.status !== "input_required") throw new Error("A new sync task waits for its link.");
    logSync("prompt", "asked", taskId, task, declaredCapabilities(ctx));
    return await ask(codec, ctx, { tool: "finance_setup", action: "sync", full, taskId }, task.state.link);
  }
  // Signed, but for another call: refuse it, as the spec asks. (McpServer turns anything a
  // tool throws into an error result, so it is one here too.)
  if (state.tool !== "finance_setup" || state.action !== "sync" || state.full !== full || typeof state.taskId !== "string") {
    console.log(JSON.stringify({ message: "MCP sync prompt", event: "other_call" }));
    return { content: [{ type: "text", text: "This retry carries the state of another call: call finance_setup again." }], isError: true };
  }

  const answer = inputResponse(ctx.mcpReq.inputResponses, OPEN_LINK);
  if (answer.kind === "elicit") await setup.answerSyncTask(state.taskId, answer.action);
  const started = Date.now();
  const task = await waitForEnd(setup, state.taskId, ctx.mcpReq.signal);
  const round = { answer: answer.kind === "elicit" ? answer.action : "none", waitedMs: Date.now() - started };
  if (task === undefined) {
    // Gone, though its state was still good: an unreadable record (logged), or one pruned.
    console.log(JSON.stringify({ message: "MCP sync prompt", event: "gone", ...round }));
    return { content: [{ type: "text", text: "This Sync now is too old to report on. finance_get_status says when each bank last synced." }], isError: true };
  }
  if (task === "unreadable") {
    // Every check this round failed (logged): the client retries, as while the sync runs.
    console.log(JSON.stringify({ message: "MCP sync prompt", event: "unreadable", ...round, task: state.taskId.slice(0, 6) }));
    return inputRequired({ requestState: await codec.mint(state, ctx) });
  }
  switch (task.state.status) {
    case "completed":
      logSync("prompt", "ended", state.taskId, task, round);
      return syncResult(task.state);
    case "cancelled":
      // Only a task client can cancel; here it is the same as a declined link.
      logSync("prompt", "ended", state.taskId, task, round);
      return syncResult({ status: "completed", problem: "declined" });
    case "input_required":
      // A retry that no longer declares URL elicitations may not be asked (spec: server
      // requirement 7): a new call gives it the link instead.
      if (!takesUrlElicitations(clientCapabilities(ctx))) {
        logSync("prompt", "no_url_elicitations", state.taskId, task, { ...round, ...declaredCapabilities(ctx) });
        return { content: [{ type: "text", text: "This client no longer shows URL elicitations: call finance_setup sync again for a link." }], isError: true };
      }
      // The retry did not answer the link: ask again, as the spec advises for missing input.
      logSync("prompt", "asked_again", state.taskId, task, round);
      return await ask(codec, ctx, state, task.state.link);
    case "working":
      // Still waiting for the owner or the sync: the client retries with the state alone.
      logSync("prompt", "waiting", state.taskId, task, { ...round, waitingFor: task.state.waitingFor });
      return inputRequired({ requestState: await codec.mint(state, ctx) });
  }
}

async function ask(codec: SyncPromptCodec, ctx: ServerContext, state: SyncPromptState, link: string): Promise<InputRequiredResult> {
  return inputRequired({ inputRequests: { [OPEN_LINK]: openLinkRequest(link) }, requestState: await codec.mint(state, ctx) });
}

/**
 * The task once it has ended or needs the link answered, or as it is after ROUND_MS or once
 * the client hangs up; undefined when it is gone. A check that fails is logged and the next
 * one tried; "unreadable" when the last one failed too.
 */
async function waitForEnd(setup: SetupActions, taskId: string, signal: AbortSignal): Promise<SyncTask | undefined | "unreadable"> {
  const deadline = Date.now() + ROUND_MS;
  for (;;) {
    let task: SyncTask | undefined | "unreadable";
    try {
      task = await setup.syncTaskState(taskId);
      if (task === undefined || isEnded(task.state) || task.state.status === "input_required") return task;
    } catch (error) {
      console.log(JSON.stringify({ message: "MCP sync prompt", event: "check_failed", ...errorFields(error), task: taskId.slice(0, 6) }));
      task = "unreadable";
    }
    if (signal.aborted || Date.now() + CHECK_EVERY_MS > deadline) return task;
    await pause(CHECK_EVERY_MS, signal);
  }
}

/** Waits ms, or less when the client hangs up. */
function pause(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done, { once: true });
  });
}
