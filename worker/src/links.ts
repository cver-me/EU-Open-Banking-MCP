// The pages behind one-time setup links (src/setup-flows.ts). An MCP tool or the API hands
// the owner a link for a step that needs them in a browser; opening it does that step
// (SetupActions.followLink, next to where the link is made). This file only serves pages:
//
// - /link/{token} for a bank: starts the authorization and sends the browser to the bank.
//   The callback then lands on /done instead of /setup.
// - /link/{token} for Sync now: starts it with this browser's PSU context (the owner is
//   present, so banks do not count it against their unattended reads), then shows /done.
// - /done: the end of either, small enough for a phone, with nothing else of /setup.
//
// Like every route, these are behind Cloudflare Access and the owner check.
import { errorMessage, PublicError } from "./errors";
import { psuContextFromRequest } from "./lib/psu";
import { escapeHtml, html, methodNotAllowed, page, redirect } from "./lib/web";
import type { SetupActions } from "./operations";
import { LINK_PATH } from "./setup-flows";
import { isStoreUnavailable } from "./store/errors";
import { syncingPage, syncProgress, type SyncParams } from "./store/sync-workflow";

export interface LinkDeps {
  /** Follows the links it hands out. */
  setup: Pick<SetupActions, "followLink">;
  /** Sync now's progress page. */
  workflow: Workflow<SyncParams>;
}

/** True for the paths handleLinkRequest serves. */
export function isLinkPath(pathname: string): boolean {
  return pathname.startsWith(LINK_PATH) || pathname === "/done";
}

export async function handleLinkRequest(request: Request, deps: LinkDeps): Promise<Response> {
  if (request.method !== "GET") return methodNotAllowed();
  const url = new URL(request.url);
  try {
    if (url.pathname === "/done") return await donePage(url, deps);
    const followed = await deps.setup.followLink(url.pathname.slice(LINK_PATH.length), psuContextFromRequest(request));
    if (followed === undefined) {
      return html(page("Link expired", "<p>This link has expired or was already used. Ask for a new one.</p>"), 410);
    }
    // A GET may redirect anywhere; only form posts are held to 'self' by the CSP.
    return redirect(followed.redirect);
  } catch (error) {
    // The link is used up by now: whatever went wrong, the owner needs a new one.
    console.error(JSON.stringify({
      message: "Setup link failed",
      errorType: error instanceof Error ? error.name : "UnknownError",
      ...(error instanceof PublicError ? { code: error.code } : {}),
    }));
    const status = isStoreUnavailable(error) || (error instanceof PublicError && error.code === "configuration_invalid") ? 503
      : error instanceof PublicError ? 400 : 500;
    return html(page("Setup could not continue", `<p>${escapeHtml(errorMessage(error))}</p>\n<p>Ask for a new link to try again.</p>`), status);
  }
}

async function donePage(url: URL, deps: LinkDeps): Promise<Response> {
  const sync = url.searchParams.get("sync");
  if (sync !== null) {
    const progress = await syncProgress(deps.workflow, sync);
    if (progress.running) return html(syncingPage(progress.html));
    return html(page("Sync", `${progress.html || "<p>Nothing to show.</p>"}\n<p>You can close this page.</p>`));
  }
  const renewed = url.searchParams.has("renewed");
  if (renewed || url.searchParams.has("connected")) {
    return html(page("Bank connected", `<p><strong>${renewed ? "Bank reconnected. The previous connection was removed." : "Bank connected."}</strong></p>
<p>Save its full history now: some banks share transactions older than 90 days only shortly after you log in. Until a sync runs, the bank's accounts do not show.</p>
<form method="post" action="/sync"><input type="hidden" name="full" value="1"><input type="hidden" name="from" value="link"><button type="submit">Sync now</button></form>
<p>Or close this page: the next scheduled sync reads the last two weeks.</p>`));
  }
  return html(page("Personal Finance", "<p>Nothing to show.</p>"));
}
