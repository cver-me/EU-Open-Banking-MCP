// MCP-only helpers: tool annotations and the one log line per tool call.
import { errorMessage, PublicError } from "../errors";
import { differenceInDays, todayIsoDate } from "../lib/dates";
import { rangeDays } from "../operations/common";

/** A tool that only reads this deployment's own state. */
export const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;
/** A tool that sets stored data (a payee's category): calling it again changes nothing more. */
export const WRITES = { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;
/** A tool that makes something new on every call (a one-time link); earlier ones stay valid. */
export const CREATES = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false } as const;
/**
 * A tool that can make a change that cannot be undone (finance_setup removing a bank
 * connection at its provider); its other actions make a new one-time link on every call.
 */
export const DESTRUCTIVE = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true } as const;

type ToolResult<T> =
  | { content: [{ type: "text"; text: string }]; structuredContent: T }
  | { content: [{ type: "text"; text: string }]; isError: true };

/** Runs one tool and logs one line about the call. Tool errors become an isError result. */
export type ToolCall = <T extends Record<string, unknown>>(
  tool: string,
  args: Record<string, unknown>,
  operation: () => Promise<T>,
) => Promise<ToolResult<T>>;

/**
 * One log line per tool call, to learn how agents use the tools and improve them: which tool
 * and client, the arguments as given, how long it took, whether it failed (code) or came back
 * incomplete (reasons), how many items came back and how many characters the answer took
 * (what the model reads, to keep answers lean). The owner is the only user, so the
 * arguments are logged as they are; results are summarized, never logged whole.
 */
export function toolCalls(client: string | undefined): ToolCall {
  return async (tool, args, operation) => {
    const started = Date.now();
    const line = { message: "MCP tool call", tool, ...(client === undefined ? {} : { client }), args: argumentShape(args) };
    try {
      const output = await operation();
      const text = JSON.stringify(output);
      console.log(JSON.stringify({ ...line, ms: Date.now() - started, ok: true, chars: text.length, ...resultShape(output) }));
      return { content: [{ type: "text", text }], structuredContent: output };
    } catch (error) {
      console.log(JSON.stringify({ ...line, ms: Date.now() - started, ok: false, ...errorFields(error) }));
      return { content: [{ type: "text", text: errorMessage(error) }], isError: true };
    }
  };
}

/** What a log line says about an error: its public code, and its type when it has none. */
export function errorFields(error: unknown): { code: string; errorType?: string } {
  if (error instanceof PublicError) return { code: error.code };
  return { code: "internal_error", errorType: error instanceof Error ? error.name : "UnknownError" };
}

/** The arguments as given, plus how long the range is and how far back it starts. */
function argumentShape(args: Record<string, unknown>): Record<string, unknown> {
  const given = Object.fromEntries(Object.entries(args).filter(([, value]) => value !== undefined));
  if (typeof args.dateFrom !== "string" || typeof args.dateTo !== "string") return given;
  return { ...given, rangeDays: rangeDays({ dateFrom: args.dateFrom, dateTo: args.dateTo }), fromDaysAgo: differenceInDays(args.dateFrom, todayIsoDate()) };
}

function resultShape(output: Record<string, unknown>): Record<string, unknown> {
  const counts: Record<string, number> = {};
  for (const [name, value] of Object.entries(output)) {
    if (Array.isArray(value)) counts[name] = value.length;
    else if (name.endsWith("ByCurrency") || name === "byCurrency") counts[`${name}Currencies`] = Object.keys(value as object).length;
  }
  return {
    ...(typeof output.complete === "boolean" ? { complete: output.complete } : {}),
    ...(Array.isArray(output.incompleteReasons) && output.incompleteReasons.length > 0 ? { incompleteReasons: output.incompleteReasons } : {}),
    ...(output.nextCursor === undefined ? {} : { morePages: true }),
    counts,
  };
}
