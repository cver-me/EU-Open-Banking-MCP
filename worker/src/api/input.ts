// Reading an operation's input from an HTTP request: query parameters for GET, a JSON body
// otherwise. The operation's own schema validates either, exactly as it does for MCP.
import type { z } from "zod";
import { PublicError } from "../errors";
import { readBoundedText } from "../lib/http";

const MAX_API_BODY_BYTES = 64 * 1024;

/**
 * Query parameters as the schema's input: numbers and booleans are read from their text,
 * everything else stays a string. A parameter given twice, or one the schema does not
 * have, is refused rather than ignored, so a typo does not silently widen a query.
 */
export function inputFromQuery(schema: z.ZodObject, params: URLSearchParams): Record<string, unknown> {
  const input: Record<string, unknown> = {};
  for (const name of new Set(params.keys())) {
    const field = schema.shape[name] as z.ZodType | undefined;
    if (field === undefined) throw new PublicError(`Unknown parameter: ${name}.`, "invalid_request");
    const values = params.getAll(name);
    if (values.length > 1) throw new PublicError(`Parameter given more than once: ${name}.`, "invalid_request");
    input[name] = fromText(baseType(field), values[0]!);
  }
  return input;
}

/**
 * The JSON object in a request body; refuses other content types, so a web form cannot post
 * here. With optional (DELETE), a request with no body at all reads as {}.
 */
export async function inputFromBody(request: Request, { optional = false } = {}): Promise<Record<string, unknown>> {
  if (optional && request.body === null && !request.headers.has("Content-Type")) return {};
  const type = request.headers.get("Content-Type") ?? "";
  if (!/^application\/json\s*(;|$)/i.test(type)) {
    throw new PublicError("Send the body as JSON (Content-Type: application/json).", "invalid_request");
  }
  const text = await readBoundedText(request, MAX_API_BODY_BYTES, new PublicError("The request body is too large.", "invalid_request"));
  let body: unknown;
  try {
    body = text.trim() === "" ? {} : JSON.parse(text);
  } catch {
    throw new PublicError("The request body is not valid JSON.", "invalid_request");
  }
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    throw new PublicError("The request body must be a JSON object.", "invalid_request");
  }
  return body as Record<string, unknown>;
}

/** The schema's type under optional, default, nullable and similar wrappers. */
function baseType(schema: z.ZodType): string {
  let current = schema;
  for (;;) {
    const def = current._zod.def as { type: string; innerType?: z.ZodType; in?: z.ZodType };
    if (def.innerType !== undefined) current = def.innerType;
    else if (def.type === "pipe" && def.in !== undefined) current = def.in;
    else return def.type;
  }
}

function fromText(type: string, text: string): unknown {
  if (type === "number" && /^-?\d+(\.\d+)?$/.test(text)) return Number(text);
  if (type === "boolean" && (text === "true" || text === "false")) return text === "true";
  // Anything else is left as given; the schema then says what was wrong with it.
  return text;
}
