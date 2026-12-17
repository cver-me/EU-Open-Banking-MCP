import { createMcpHandler } from "@modelcontextprotocol/server";
import { handleApiRequest } from "./api";
import { ownerPrincipal } from "./lib/owner";
import { psuContextFromRequest } from "./lib/psu";
import { errorMessage } from "./errors";
import { errorPage, html, isCrossSite, methodNotAllowed, readForm, redirect, requireSameOrigin } from "./lib/web";
import { createFinanceServer } from "./mcp/server";
import { syncPromptCodec as syncPromptCodecFor, type SyncPromptCodec } from "./mcp/sync-prompt";
import { financeSkills } from "./mcp/skills";
import { alertSection, configurationAlert, sendAlert, storeUnavailableAlert, type AlertEnv } from "./alerts";
import { configuredProviders, setupFlows, type ProviderEnv } from "./providers/registry";
import type { BankProvider } from "./providers/types";
import { handleLinkRequest, isLinkPath } from "./links";
import { landing } from "./setup-flows";
import type { OperationContext, SetupActions } from "./operations";
import { setupActions } from "./setup-actions";
import { handleSetupRequest } from "./setup";
import { openTransactionStore, storeFailureSection, storeSection, type OpenedStore } from "./store/binding";
import { describeError, isMomentaryFailure, isStoreUnavailable, type StoreFailure } from "./store/errors";
import { decisionModel } from "./store/decision-model";
import { storedData, unavailableData } from "./store/stored-reads";
import { FinanceSync, syncingPage, syncProgress, type SyncParams } from "./store/sync-workflow";

const SECURITY_HEADERS = {
  "Cache-Control": "no-store",
  "Content-Security-Policy":
    "default-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
  "Referrer-Policy": "no-referrer",
  "Strict-Transport-Security": "max-age=31536000",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
} as const;

// MCP requests here are small JSON-RPC calls with a few scalar arguments.
const MAX_MCP_REQUEST_BODY_BYTES = 64 * 1024;

export default {
  async fetch(request, env, context): Promise<Response> {
    // Worker-level Cloudflare Access validates the request before invocation.
    // Keep this check so a missing or bypassed Access policy fails closed.
    if (context.access === undefined) {
      return withSecurityHeaders(Response.json({ error: "access_required" }, { status: 403 }));
    }
    // Access let the request in; check it is this deployment's application and its owner.
    const principal = await ownerPrincipal(context.access, env as never);
    if (principal === undefined) {
      return withSecurityHeaders(Response.json({ error: "owner_required" }, { status: 403 }));
    }
    return withSecurityHeaders(await route(request, env, context, principal));
  },
  // No scheduled handler: the sync Workflow has its own cron schedule (cloudflare.config.ts).
} satisfies ExportedHandler<Env>;

async function route(request: Request, env: Env, context: ExecutionContext, principal: string): Promise<Response> {
  const { pathname } = new URL(request.url);

  const opened = await transactionStore(env);
  // A database error can be momentary, so one request does not email the owner: a lasting one
  // also fails the scheduled sync, which alerts. The other failures need the owner now.
  if ("failure" in opened && !isMomentaryFailure(opened.failure)) {
    context.waitUntil(sendAlert(alertEnv(env), storeUnavailableAlert(opened.failure)));
  }
  // What the API, the MCP server and the one-time links share.
  const providerEnv = env as unknown as ProviderEnv;
  const providersFor = () => configuredProviders(providerEnv);
  const flows = setupFlows(providerEnv);
  const workflow = syncWorkflow(env);
  // A broken store refuses every data read (unavailableData), while the setup operations
  // still answer, so finance_get_status can say what is wrong over MCP and the API alike.
  const setup = setupActions({ origin: new URL(request.url).origin, providers: providersFor, flows, opened, alerts: alertEnv(env), workflow });
  const operations = (): OperationContext => ({
    data: "failure" in opened ? unavailableData(opened.failure) : storedData(opened.store, decisionModel(env.AI, env.AI_GATEWAY_ID)),
    setup,
  });
  if (pathname === "/api" || pathname.startsWith("/api/")) {
    return handleApiRequest({
      request, operations: operations(), psu: psuContextFromRequest(request), codeVersion: env.CF_VERSION_METADATA.id,
    });
  }
  if (isLinkPath(pathname)) return handleLinkRequest(request, { setup, workflow });
  if (pathname === "/mcp") {
    // Sync now's prompt signs its requestState with a key derived from the store's secret.
    // Without the key, sync gives the link (logged as "MCP sync link"); the other tools work.
    let syncPromptCodec: SyncPromptCodec | undefined;
    if (!("failure" in opened)) {
      try {
        syncPromptCodec = syncPromptCodecFor(await opened.store.requestStateKey(), principal);
      } catch (error) {
        console.error(JSON.stringify({ message: "requestState key unavailable", errorType: error instanceof Error ? error.name : "UnknownError" }));
      }
    }
    return handleMcpRequest(request, operations(), syncPromptCodec);
  }
  if (pathname === "/sync") return handleSyncRequest(request, setup);

  let providers: BankProvider[];
  try {
    providers = providersFor();
  } catch (error) {
    console.error(JSON.stringify({ message: "Invalid Worker configuration", errorType: error instanceof Error ? error.name : "UnknownError" }));
    context.waitUntil(sendAlert(alertEnv(env), configurationAlert()));
    return Response.json({ error: "service_unavailable" }, { status: 503 });
  }
  const query = new URL(request.url).searchParams;
  const syncing = query.get("sync");
  const progress = syncing === null || "failure" in opened || pathname !== "/setup"
    ? { running: false, html: "" }
    : await syncProgress(syncWorkflow(env), syncing);
  // A running sync's page reloads every few seconds: show only its progress, not the banks.
  if (progress.running) return html(syncingPage(progress.html));
  const setupResponse = await handleSetupRequest(request, providers, async () => {
    const stored = "failure" in opened
      ? storeFailureSection(opened.failure)
      : await storeSection(opened.store, query.has("connected") || query.has("renewed"));
    return `${progress.html}${stored}\n${alertSection(alertEnv(env))}`;
  });
  return setupResponse ?? Response.json({ error: "not_found" }, { status: 404 });
}

/** The MCP tools: every answer comes from the store; the banks are read by the sync alone. */
async function handleMcpRequest(request: Request, context: OperationContext, syncPromptCodec: SyncPromptCodec | undefined): Promise<Response> {
  // MCP clients (Claude, ChatGPT, Claude Code) call from servers and send no Origin. A
  // browser page from another site does; refuse it (the MCP spec requires Origin checks).
  if (isCrossSite(request)) return Response.json({ error: "origin_not_allowed" }, { status: 403 });
  const started = Date.now();
  // Which client is calling: product names from its headers.
  const client = [request.headers.get("User-Agent"), request.headers.get("X-Anthropic-Client")]
    .filter((part): part is string => part !== null).join(" / ").slice(0, 100) || undefined;
  // Stateless: one server per request, 2025-era clients served by the stateless fallback.
  const skills = await financeSkills();
  const response = await createMcpHandler(() => createFinanceServer(context, {
    skills, ...(client === undefined ? {} : { client }), ...(syncPromptCodec === undefined ? {} : { syncPromptCodec }),
  }), {
    legacy: "stateless",
    responseMode: "auto",
    maxRequestBodySize: MAX_MCP_REQUEST_BODY_BYTES,
    onerror(error) {
      console.error(JSON.stringify({ message: "MCP request failed", errorType: error.name }));
    },
  }).fetch(request);
  console.log(JSON.stringify({
    message: "MCP request",
    // 2025-era requests carry the method only in their body.
    method: request.headers.get("Mcp-Method") ?? "legacy",
    // A tasks/* request names its task ID, which stands for the task: keep it out of the logs.
    ...(request.headers.get("Mcp-Name") === null || request.headers.get("Mcp-Method")?.startsWith("tasks/") ? {} : { name: request.headers.get("Mcp-Name") }),
    ...(client === undefined ? {} : { client }),
    status: response.status,
    ms: Date.now() - started,
    ...await rejection(response),
  }));
  return response;
}

/**
 * Why a JSON answer refused the request, if it did: a protocol error, or a tool call turned
 * away before the tool ran (an argument out of range, a date in the future). Read from a
 * copy, so the client still gets the whole body; streamed answers are not read.
 */
async function rejection(response: Response): Promise<{ error?: string }> {
  if (!(response.headers.get("Content-Type") ?? "").includes("application/json")) return {};
  const body = await response.clone().json().catch(() => undefined) as
    { error?: { message?: string }; result?: { isError?: boolean; content?: Array<{ text?: string }> } } | undefined;
  const error = body?.error?.message ?? (body?.result?.isError === true ? body.result.content?.[0]?.text : undefined);
  return error === undefined ? {} : { error: error.slice(0, 500) };
}

/**
 * "Sync now" from /setup, or from the /done page a one-time link ends on: starts the sync
 * Workflow with the owner's PSU context (the owner is present, so banks do not count it
 * against their unattended reads) and shows its progress. A full re-read is asked for by the
 * form shown right after connecting or reconnecting.
 */
async function handleSyncRequest(request: Request, setup: SetupActions): Promise<Response> {
  if (request.method !== "POST") return methodNotAllowed();
  try {
    requireSameOrigin(request);
  } catch (error) {
    return html(errorPage(errorMessage(error)), 403);
  }
  try {
    const form = await readForm(request, { optional: true });
    const id = await setup.startSync(psuContextFromRequest(request), form.full === "1");
    // Sync now from the page a one-time link ends on stays on those slim pages.
    return redirect(landing(form.from === "link" ? "link" : "setup", `sync=${encodeURIComponent(id)}`));
  } catch (error) {
    console.error(JSON.stringify({ message: "Sync could not start", errorType: error instanceof Error ? error.name : "UnknownError" }));
    return html(errorPage(errorMessage(error)), isStoreUnavailable(error) ? 503 : 500);
  }
}

function syncWorkflow(env: Env): Workflow<SyncParams> {
  return (env as unknown as { SYNC_WORKFLOW: Workflow<SyncParams> }).SYNC_WORKFLOW;
}

/** The stored history: `{ store }` when it works, `{ failure }` when it cannot be used. */
async function transactionStore(env: Env): Promise<OpenedStore> {
  try {
    return { store: await openTransactionStore(env as never) };
  } catch (error) {
    const failure: StoreFailure = isStoreUnavailable(error) ? error.failure : "database_error";
    console.error(JSON.stringify({ message: "Stored history unavailable", failure, ...(isStoreUnavailable(error) ? {} : describeError(error)) }));
    return { failure };
  }
}

function alertEnv(env: Env): AlertEnv {
  return env as unknown as AlertEnv;
}

export { FinanceSync };

/** Every response, except the API's answers with an ETag, which the owner's device may keep: they keep their own Cache-Control. */
function withSecurityHeaders(response: Response): Response {
  const secured = new Response(response.body, response);
  const kept = secured.headers.has("ETag") && secured.headers.has("Cache-Control");
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
    if (name !== "Cache-Control" || !kept) secured.headers.set(name, value);
  }
  return secured;
}
