// Sync now as an MCP task (the io.modelcontextprotocol/tasks extension, 2026-07-28).
//
// Sync now needs the owner in a browser: the banks waive their limit on unattended reads only
// for a request that carries the owner's own IP address and browser, which a tool call from
// an MCP client's servers does not. So the sync still starts from a one-time link; a task
// lets the client show that link itself (a URL elicitation) and follow the sync to its end,
// so the model gets the result rather than the owner checking a page.
//
// finance_setup with action sync returns a task only to a client that declares both the
// Tasks extension and URL elicitations on that request; a client with URL elicitations alone
// gets the prompt (./sync-prompt.ts), any other the link as before. Served as an SDK server
// extension (experimental in 2.5.0). The task:
//
//   input_required (inputRequests: open the link) → working (waiting for the link, then
//   syncing) → completed (synced, another sync was running, or did not run or not to the
//   end: isError); or → cancelled, by tasks/cancel before the link is opened
//
// Its state lives in the setup records and the sync Workflow (SetupActions.syncTask...), so
// any request can answer a poll: this server is stateless.
import {
  MissingRequiredClientCapabilityError,
  ProtocolError,
  ProtocolErrorCode,
  type ClientCapabilities,
  type Result,
  type ServerContext,
  type ServerExtension,
} from "@modelcontextprotocol/server";
import { z } from "zod";
import { errorMessage } from "../errors";
import type { SetupActions, SyncTask, SyncTaskState } from "../operations";
import { setup as setupOperation } from "../operations/setup";
import { errorFields } from "./common";
import { clientCapabilities, declaredCapabilities, isEnded, logSync, OPEN_LINK, openLinkRequest, syncResult, takesUrlElicitations } from "./sync-link";

export const TASKS_EXTENSION = "io.modelcontextprotocol/tasks";
/** How often to poll: the owner takes a while to open a link; a two-week sync a minute or so. */
const POLL_INTERVAL_MS = 5_000;

/**
 * The Tasks extension, for sync tasks: advertised in server/discover; answers finance_setup's
 * sync with a task for a client that takes one; serves tasks/get, tasks/update and
 * tasks/cancel. Unknown or expired task IDs are invalid params, as the spec asks.
 */
export function syncTasksExtension(setup: SetupActions): ServerExtension {
  return {
    id: TASKS_EXTENSION,
    setup(ctx) {
      // Runs before McpServer's own tools/call handler, which would check a task handle
      // against finance_setup's outputSchema; it also runs before the arguments are checked,
      // so they are checked here, and anything else goes on to the tool as it is.
      ctx.use("tools/call", async (request, requestCtx, next) => {
        const params = request.params as { name?: unknown; arguments?: unknown } | undefined;
        if (params?.name !== setupOperation.name) return next(request, requestCtx);
        const args = setupOperation.input.safeParse(params.arguments ?? {});
        if (!args.success || args.data.action !== "sync") return next(request, requestCtx);
        // Without a task, finance_setup prompts or gives the link (./sync-prompt.ts).
        if (!takesSyncTask(requestCtx)) return next(request, requestCtx);
        try {
          return await createSyncTask(setup, args.data.full, requestCtx);
        } catch (error) {
          console.log(JSON.stringify({ message: "MCP sync task", event: "create_failed", ...errorFields(error) }));
          return { content: [{ type: "text", text: errorMessage(error) }], isError: true };
        }
      });

      const params = { params: z.object({ taskId: z.string().max(100) }).loose() };

      ctx.setRequestHandler("tasks/get", params, logged("tasks/get", async ({ taskId }, requestCtx) => {
        requireTasks(requestCtx);
        const task = await setup.syncTaskState(taskId);
        if (task === undefined) throw unknownTask();
        if (isEnded(task.state)) logSync("task", "ended", taskId, task);
        return taskFields(taskId, task, takesUrlElicitations(clientCapabilities(requestCtx)));
      }));

      ctx.setRequestHandler("tasks/update", params, logged("tasks/update", async ({ taskId }, requestCtx) => {
        requireTasks(requestCtx);
        // Responses to keys this task never asked, or asked already, are ignored, as the spec asks.
        const response = z.object({ action: z.enum(["accept", "decline", "cancel"]) }).safeParse(requestCtx.mcpReq.inputResponses?.[OPEN_LINK]);
        const known = response.success
          ? await setup.answerSyncTask(taskId, response.data.action)
          : await setup.syncTaskState(taskId) !== undefined;
        if (!known) throw unknownTask();
        return {};
      }));

      ctx.setRequestHandler("tasks/cancel", params, logged("tasks/cancel", async ({ taskId }, requestCtx) => {
        requireTasks(requestCtx);
        if (!await setup.cancelSyncTask(taskId)) throw unknownTask();
        return {};
      }));
    },
  };
}

/** True when this request's client takes a sync task: it declares Tasks and URL elicitations. */
function takesSyncTask(ctx: ServerContext): boolean {
  const capabilities = clientCapabilities(ctx);
  return declaresTasks(capabilities) && takesUrlElicitations(capabilities);
}

/** A new sync task, as the tools/call result that hands it to the client. */
async function createSyncTask(setup: SetupActions, full: boolean, ctx: ServerContext): Promise<Result> {
  const { taskId, ...task } = await setup.syncTask(full);
  // The seed state: a Task alone. The link to open comes with the first tasks/get.
  const result = { resultType: "task", ...baseFields(taskId, task) };
  logSync("task", "created", taskId, task, declaredCapabilities(ctx));
  return result;
}

/**
 * A task as tasks/get returns it: its status, and the link to open or the result. The link
 * goes only to a request whose client declares URL elicitations, as capabilities are declared
 * per request; to any other, the task still waits for the link (working).
 */
function taskFields(taskId: string, task: SyncTask, urlElicitations: boolean): Record<string, unknown> {
  const { state } = task;
  const fields = baseFields(taskId, task);
  switch (state.status) {
    case "input_required":
      if (!urlElicitations) return { ...fields, status: "working", statusMessage: statusMessage({ status: "working", waitingFor: "link" }) };
      return {
        ...fields,
        inputRequests: { [OPEN_LINK]: openLinkRequest(state.link) },
      };
    case "completed":
      return { ...fields, result: syncResult(state) };
    default:
      return fields;
  }
}

/** What every task answer carries: its status and times. */
function baseFields(taskId: string, { createdAt, updatedAt, expiresAt, state }: SyncTask): Record<string, unknown> {
  return {
    taskId,
    status: state.status,
    statusMessage: statusMessage(state),
    createdAt: new Date(createdAt).toISOString(),
    lastUpdatedAt: new Date(updatedAt).toISOString(),
    ttlMs: expiresAt - createdAt,
    ...(isEnded(state) ? {} : { pollIntervalMs: POLL_INTERVAL_MS }),
  };
}

function statusMessage(state: SyncTaskState): string {
  switch (state.status) {
    case "input_required":
      return "Waiting for the owner to open the Sync now link.";
    case "working":
      return state.waitingFor === "link" ? "Waiting for the owner to open the Sync now link." : "Syncing every bank.";
    case "completed":
      if ("problem" in state) return state.problem === "failed" ? "The sync failed." : "Nothing was synced.";
      return state.outcome === "synced" ? "Sync done." : "Another sync was already running; its data shows when it ends.";
    case "cancelled":
      return "Cancelled before the link was opened.";
  }
}

function declaresTasks(capabilities: ClientCapabilities | undefined): boolean {
  const declared = capabilities?.extensions?.[TASKS_EXTENSION];
  return typeof declared === "object" && declared !== null && !Array.isArray(declared);
}

/** tasks/* from a client that did not declare the extension on that request is refused, as the spec asks. */
function requireTasks(ctx: ServerContext): void {
  if (!declaresTasks(clientCapabilities(ctx))) {
    throw new MissingRequiredClientCapabilityError({ requiredCapabilities: { extensions: { [TASKS_EXTENSION]: {} } } });
  }
}

/**
 * A tasks/* handler whose failures are logged and come back as an internal error that says
 * where to look, not the error's own text; protocol errors (unknown task, missing
 * capability) go back as they are.
 */
function logged<A extends unknown[], R>(method: string, handler: (...args: A) => Promise<R>): (...args: A) => Promise<R> {
  return async (...args) => {
    try {
      return await handler(...args);
    } catch (error) {
      if (error instanceof ProtocolError) throw error;
      console.log(JSON.stringify({ message: "MCP sync task", event: "request_failed", method, ...errorFields(error) }));
      throw new ProtocolError(ProtocolErrorCode.InternalError, errorMessage(error));
    }
  };
}

function unknownTask(): ProtocolError {
  return new ProtocolError(ProtocolErrorCode.InvalidParams, "Failed to retrieve task: Task not found or expired");
}
