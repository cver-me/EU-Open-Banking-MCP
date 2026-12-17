// The JSON API under /api/v1: every MCP tool as a route (same operation, same validation,
// same answer), except that setup, one finance_setup tool over MCP, is a route per step here, plus Sync now started directly by a client the owner is
// using (its request carries their presence). It sits behind the same
// Cloudflare Access application and owner check as every other route (src/index.ts), so it
// adds no login of its own.
import { z } from "zod";
import { PublicError } from "../errors";
import type { PsuContext } from "../lib/psu";
import { todayIsoDate } from "../lib/dates";
import { isCrossSite } from "../lib/web";
import { API_OPERATIONS, type ApiOperationName, type Operation, type OperationContext } from "../operations";
import { storeFailureHelp } from "../store/binding";
import { describeError, isStoreUnavailable } from "../store/errors";
import { inputFromBody, inputFromQuery } from "./input";

const API_PREFIX = "/api/v1";

/** What a request may use; each is read only by the routes that need it. */
export interface ApiContext {
  request: Request;
  /** What the operations run with, as for MCP. */
  operations: OperationContext;
  psu: PsuContext;
  /** The deployed Worker version, so an ETag changes with the code that made the answer. */
  codeVersion: string;
}

type Method = "GET" | "POST" | "PUT" | "DELETE";

interface Route {
  method: Method;
  /** Under API_PREFIX; `{name}` matches one path segment. */
  path: string;
  summary: string;
  operation?: Operation;
  handle(context: ApiContext, params: Record<string, string>): Promise<Response>;
}

/**
 * Where each operation is served. Every operation has exactly one route (tests check it).
 * `stored`: the answer comes from the stored data, today's date and the code alone, so it carries an
 * ETag and `private, no-cache`: the owner's device may keep it and asks again with the ETag,
 * getting 304 Not Modified without the read while nothing stored changed. `"kept by the app"`:
 * the same ETag, but `private, no-store`, as the app keeps the answer in its own copy and asks
 * with If-None-Match itself; its HTTP cache keeping a second copy would only double it.
 */
type OperationRoute = { method: Method; path: string; stored?: true | "kept by the app" };
const OPERATION_ROUTES: Record<ApiOperationName, OperationRoute> = {
  finance_list_accounts: { method: "GET", path: "/accounts", stored: true },
  finance_get_balances: { method: "GET", path: "/balances", stored: true },
  finance_list_transactions: { method: "GET", path: "/transactions", stored: true },
  finance_search_transactions: { method: "GET", path: "/transactions/search", stored: true },
  finance_set_transaction_note: { method: "PUT", path: "/transactions/{id}/note" },
  finance_list_notes: { method: "GET", path: "/notes", stored: true },
  finance_get_cash_flow: { method: "GET", path: "/cash-flow", stored: true },
  finance_get_spending_breakdown: { method: "GET", path: "/spending", stored: true },
  finance_list_recurring: { method: "GET", path: "/recurring", stored: true },
  finance_review_activity: { method: "GET", path: "/review", stored: true },
  finance_list_payee_categories: { method: "GET", path: "/payees", stored: true },
  finance_set_payee_category: { method: "PUT", path: "/payees/category" },
  finance_set_same_payee: { method: "PUT", path: "/payees/same" },
  finance_set_account_name: { method: "PUT", path: "/accounts/{accountId}/name" },
  finance_get_status: { method: "GET", path: "/status" },
  finance_list_connections: { method: "GET", path: "/connections" },
  finance_list_banks: { method: "GET", path: "/banks" },
  finance_connect_bank: { method: "POST", path: "/connections/link" },
  finance_renew_connection: { method: "POST", path: "/connections/{connectionId}/link" },
  finance_remove_connection: { method: "DELETE", path: "/connections/{connectionId}" },
  finance_sync_now: { method: "POST", path: "/sync/link" },
  finance_get_snapshot: { method: "GET", path: "/snapshot", stored: "kept by the app" },
  finance_get_payee_lists: { method: "GET", path: "/payees/lists", stored: true },
};

const syncBodySchema = z.strictObject({
  full: z.boolean().default(false).describe("Read again all the history each bank shares, as right after connecting one"),
});

const ROUTES: Route[] = [
  ...API_OPERATIONS.map((operation): Route => {
    // Complete by type (keyed by ApiOperationName); the check catches an operation listed without one.
    const where = OPERATION_ROUTES[operation.name as ApiOperationName] as OperationRoute | undefined;
    if (where === undefined) throw new Error(`No API route for ${operation.name}`);
    const { stored, ...route } = where;
    return {
      ...route,
      summary: operation.title,
      operation,
      async handle(context, params) {
        const raw = context.request.method === "GET"
          ? inputFromQuery(operation.input, new URL(context.request.url).searchParams)
          : await inputFromBody(context.request, { optional: context.request.method === "DELETE" });
        // Path parameters, such as a connection to remove, are part of the input too.
        const input = parse(operation.input, { ...raw, ...params });
        // Read before the answer: a write in between makes the next request read again, never the reverse.
        const etag = stored === undefined ? undefined : await storedETag(context);
        if (etag === undefined) return Response.json(await operation.run(context.operations, input));
        // private: only the owner's own device may keep it; no-cache: and must ask again each time.
        const headers = { ETag: etag, "Cache-Control": stored === true ? "private, no-cache" : "private, no-store" };
        if (matches(context.request.headers.get("If-None-Match"), etag)) return new Response(null, { status: 304, headers });
        return Response.json(await operation.run(context.operations, input), { headers });
      },
    };
  }),
  {
    method: "POST",
    path: "/sync",
    summary: "Sync now: read the banks with the owner present (not counted against their daily unattended reads)",
    async handle(context) {
      const { full } = parse(syncBodySchema, await inputFromBody(context.request));
      const id = await context.operations.setup.startSync(context.psu, full);
      return Response.json({ id, state: "running" }, { status: 202 });
    },
  },
  {
    method: "GET",
    path: "/sync/{id}",
    summary: "Where a Sync now run is: running, complete, skipped (another sync was running), failed or not_found",
    async handle(context, { id }) {
      const status = await context.operations.setup.syncState(id!);
      return Response.json({ id, ...status }, { status: status.state === "not_found" ? 404 : 200 });
    },
  },
];

/**
 * The stored data's version, today's date (answers look back from today) and the deployed code's
 * version, or undefined before anything is stored.
 */
async function storedETag({ operations, codeVersion }: ApiContext): Promise<string | undefined> {
  const version = await operations.data.version();
  return version === undefined ? undefined : `"${version}.${todayIsoDate()}.${codeVersion}"`;
}

/** True when If-None-Match names `etag`; weak or not, as Cloudflare makes an ETag weak when it compresses the answer. */
function matches(ifNoneMatch: string | null, etag: string): boolean {
  return ifNoneMatch?.split(",").some((tag) => tag.trim().replace(/^W\//, "") === etag) ?? false;
}

/** Handles every path under /api; logs one line per request. */
export async function handleApiRequest(context: ApiContext): Promise<Response> {
  const started = Date.now();
  const { request } = context;
  const url = new URL(request.url);
  let route: Route | undefined;
  let response: Response;
  try {
    // A web page on another site sends its Origin; refuse it, as /mcp does.
    if (isCrossSite(request)) {
      response = errorResponse(403, "origin_not_allowed", "Requests from other sites are refused.");
    } else if (url.pathname === API_PREFIX || url.pathname === `${API_PREFIX}/`) {
      response = request.method === "GET" ? Response.json(apiIndex()) : methodNotAllowed(["GET"]);
    } else {
      const found = match(url.pathname, request.method);
      if (found === undefined) response = errorResponse(404, "not_found", "No such API route. GET /api/v1 lists them.");
      else if ("allow" in found) response = methodNotAllowed(found.allow);
      else {
        route = found.route;
        response = await found.route.handle(context, found.params);
      }
    }
  } catch (error) {
    response = responseForError(error);
  }
  console.log(JSON.stringify({
    message: "API request",
    method: request.method,
    route: route?.path ?? url.pathname.slice(0, 100),
    ...(route?.operation === undefined ? {} : { operation: route.operation.name }),
    status: response.status,
    ms: Date.now() - started,
    ...(errorCodes.has(response) ? { code: errorCodes.get(response) } : {}),
  }));
  return response;
}

/** GET /api/v1: every route, and for operations the JSON Schema of their input and output. Built once, on first use. */
let apiIndexCache: object | undefined;
function apiIndex(): object {
  apiIndexCache ??= {
    routes: ROUTES.map((route) => ({
      method: route.method,
      path: `${API_PREFIX}${route.path}`,
      summary: route.summary,
      ...(route.operation === undefined ? {} : {
        operation: route.operation.name,
        description: route.operation.description,
        input: z.toJSONSchema(route.operation.input, { io: "input", unrepresentable: "any" }),
        output: z.toJSONSchema(route.operation.output, { io: "output", unrepresentable: "any" }),
      }),
    })),
  };
  return apiIndexCache;
}

function match(pathname: string, method: string):
  | { route: Route; params: Record<string, string> }
  | { allow: Method[] }
  | undefined {
  const segments = pathname.slice(API_PREFIX.length).split("/").slice(1);
  if (!pathname.startsWith(`${API_PREFIX}/`)) return undefined;
  const allow: Method[] = [];
  for (const route of ROUTES) {
    const pattern = route.path.split("/").slice(1);
    if (pattern.length !== segments.length) continue;
    const params: Record<string, string> = {};
    let matches = true;
    for (const [index, part] of pattern.entries()) {
      const segment = segments[index]!;
      if (part.startsWith("{") && part.endsWith("}")) {
        let value: string;
        try {
          value = decodeURIComponent(segment);
        } catch {
          matches = false;
          break;
        }
        if (value === "" || value.length > 200) matches = false;
        params[part.slice(1, -1)] = value;
      } else if (part !== segment) {
        matches = false;
      }
      if (!matches) break;
    }
    if (!matches) continue;
    if (route.method === method) return { route, params };
    allow.push(route.method);
  }
  return allow.length === 0 ? undefined : { allow };
}

function parse<S extends z.ZodType>(schema: S, input: unknown): z.output<S> {
  const result = schema.safeParse(input);
  if (!result.success) throw new InvalidInput(result.error);
  return result.data;
}

class InvalidInput extends Error {
  constructor(readonly zodError: z.ZodError) {
    super("Invalid input");
  }
}

/** HTTP status for a known error code: the caller's mistake, something missing, a state, or a bank. */
function statusFor(code: string): number {
  if (code === "unknown_session" || code === "unknown_provider" || code === "provider_not_found" || code === "unknown_payee" || code === "unknown_transaction" || code === "not_supported") return 404;
  if (code === "configuration_invalid") return 503;
  if (code === "not_synced" || code === "setup_required" || code === "connection_limit_reached" || code === "connection_incomplete") return 409;
  if (code.startsWith("provider_") || code.startsWith("aspsp_") || code.startsWith("upstream_") || code === "invalid_upstream_response") return 502;
  return 400;
}

function responseForError(error: unknown): Response {
  if (error instanceof InvalidInput) {
    return errorResponse(400, "invalid_request", "The input is not valid.", {
      issues: error.zodError.issues.map(({ path, message }) => ({ path: path.join("."), message })),
    });
  }
  if (isStoreUnavailable(error)) {
    return errorResponse(503, "store_unavailable", `Stored history is unavailable (${error.failure}). ${storeFailureHelp(error.failure)}`, {
      failure: error.failure,
    });
  }
  if (error instanceof PublicError) return errorResponse(statusFor(error.code), error.code, error.message);
  console.error(JSON.stringify({ message: "API request failed", ...describeError(error) }));
  return errorResponse(500, "internal_error", "The request could not be completed. The Worker logs say why.");
}

/** The error code of each error response, for the request log line. */
const errorCodes = new WeakMap<Response, string>();

function errorResponse(status: number, error: string, message: string, fields: Record<string, unknown> = {}, headers?: HeadersInit): Response {
  const response = Response.json({ error, message, ...fields }, { status, ...(headers === undefined ? {} : { headers }) });
  errorCodes.set(response, error);
  return response;
}

function methodNotAllowed(allow: Method[]): Response {
  return errorResponse(405, "method_not_allowed", `Use ${allow.join(" or ")}.`, {}, { Allow: allow.join(", ") });
}
