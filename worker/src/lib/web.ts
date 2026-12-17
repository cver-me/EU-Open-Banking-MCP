// HTML, form, callback and CSRF helpers for the protected setup pages.
import { z } from "zod";
import { errorMessage, PublicError } from "../errors";
import type { ProviderKey } from "../finance";
import { landing, type ReturnTo, type SetupFlows } from "../setup-flows";
import { readBoundedText } from "./http";

const MAX_FORM_BYTES = 4_096;

export function html(body: string, status = 200): Response {
  return new Response(body, { status, headers: { "Content-Type": "text/html; charset=utf-8" } });
}

export function redirect(location: string): Response {
  return new Response(null, { status: 303, headers: { Location: location } });
}

export function methodNotAllowed(): Response {
  return new Response("Method not allowed", { status: 405 });
}

export function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

/** A minimal page, small enough for a phone. */
export function page(title: string, body: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(title)}</title></head><body><main><h1>Personal Finance</h1>
${body}
</main></body></html>`;
}

/** True when a browser page on another site sent the request (clients that send no Origin pass). */
export function isCrossSite(request: Request): boolean {
  const origin = request.headers.get("Origin");
  return origin !== null && origin !== new URL(request.url).origin;
}

export function errorPage(message: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Setup error</title></head><body><main><h1>Setup could not continue</h1><p>${escapeHtml(message)}</p><p><a href="/setup">Return to setup</a></p></main></body></html>`;
}

/** Interstitial with a plain link: form-action 'self' forbids redirecting a form post to the bank. */
export function authorizationPage(authorizationUrl: string, providerLabel: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Continue to bank</title></head><body><main><h1>Continue to your bank</h1><p>${escapeHtml(providerLabel)} is ready to connect your account.</p><p><a href="${escapeHtml(authorizationUrl)}" rel="noreferrer">Open bank</a></p><p><a href="/setup">Cancel</a></p></main></body></html>`;
}

/** Reads a small urlencoded form; an empty object when the request has no form body. */
export async function readForm(request: Request, { optional = false } = {}): Promise<Record<string, string>> {
  const contentType = request.headers.get("Content-Type") ?? "";
  if (!contentType.startsWith("application/x-www-form-urlencoded")) {
    if (optional && request.body === null) return {};
    throw new PublicError("Unsupported form content type.", "invalid_form");
  }
  const text = await readBoundedText(
    request,
    MAX_FORM_BYTES,
    new PublicError("The setup form was unexpectedly large.", "invalid_form"),
  );
  return Object.fromEntries(new URLSearchParams(text));
}

/** Rejects cross-site form posts to setup routes. */
export function requireSameOrigin(request: Request): void {
  const origin = request.headers.get("Origin");
  const expectedOrigin = new URL(request.url).origin;
  const opaqueOrMissingOrigin = origin === null || origin === "null";
  if (
    origin === expectedOrigin ||
    (opaqueOrMissingOrigin && request.headers.get("Sec-Fetch-Site") === "same-origin")
  ) {
    return;
  }
  throw new PublicError("Invalid setup request origin.", "invalid_origin");
}

/**
 * Validates an OAuth redirect back from the bank: no error parameter, a code, and a state
 * naming a flow this Worker started for this provider (taken, so it works once). Returns
 * what the flow recorded for the callback.
 */
export async function readAuthorizationCallback(
  url: URL,
  flows: SetupFlows,
  provider: ProviderKey,
): Promise<{ code: string; fields: string[]; returnTo: ReturnTo }> {
  if (url.searchParams.has("error")) {
    throw new PublicError("Bank authorization was cancelled or denied.", "authorization_denied");
  }
  const code = z.string().min(1).max(4_096).parse(url.searchParams.get("code"));
  const { fields, returnTo } = await flows.take(url.searchParams.get("state") ?? "", provider);
  return { code, fields, returnTo };
}

/** Where a finished bank authorization lands: /setup, or the page a one-time link ends on. */
export function connectedLocation(returnTo: ReturnTo, renewed: boolean): string {
  return landing(returnTo, `${renewed ? "renewed" : "connected"}=1`);
}

/** The error page every setup route returns. */
export function setupErrorResponse(error: unknown): Response {
  return html(errorPage(errorMessage(error)), 400);
}
