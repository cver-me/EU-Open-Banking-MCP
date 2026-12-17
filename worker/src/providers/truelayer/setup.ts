import { z } from "zod";
import { PublicError } from "../../errors";
import { base64UrlEncode, sha256 } from "../../lib/crypto";
import {
  authorizationPage,
  connectedLocation,
  escapeHtml,
  html,
  methodNotAllowed,
  readAuthorizationCallback,
  readForm,
  redirect,
  requireSameOrigin,
  setupErrorResponse,
} from "../../lib/web";
import { CONSENT_WARNING_DAYS } from "../shared";
import { invalidState, type ReturnTo, type SetupFlows } from "../../setup-flows";
import type { ConnectRequest, ProviderSetup, SetupConnection } from "../types";
import { trueLayerAuthorizationUrl, type TrueLayerClient, type TrueLayerConnectionSummary } from "./client";
import type { TrueLayerConfig } from "./config";

const CONNECT_PATH = "/setup/truelayer/connect";
const REMOVE_PATH = "/setup/truelayer/remove";
const CALLBACK_PATH = "/callback/truelayer";

export class TrueLayerSetup implements ProviderSetup {
  constructor(
    private readonly config: TrueLayerConfig,
    private readonly client: TrueLayerClient,
    private readonly flows: SetupFlows,
  ) {}

  /** TrueLayer picks the bank on its own page, so only a reconnect's connection is given. */
  async startConnect(request: ConnectRequest, origin: string, returnTo: ReturnTo): Promise<string> {
    const replaces = request.replaces === undefined ? undefined : z.uuid().parse(request.replaces);
    const codeVerifier = base64UrlEncode(crypto.getRandomValues(new Uint8Array(48)));
    const codeChallenge = base64UrlEncode(await sha256(codeVerifier));
    const state = await this.flows.start("truelayer", [codeVerifier, ...(replaces === undefined ? [] : [replaces])], returnTo);
    return trueLayerAuthorizationUrl(this.config, `${origin}${CALLBACK_PATH}`, state, codeChallenge);
  }


  connections(): Promise<SetupConnection[]> {
    return this.client.connectionDetails();
  }

  async remove(connectionId: string): Promise<void> {
    const id = z.uuid().safeParse(connectionId);
    if (!id.success) throw new PublicError("No such connection.", "unknown_session");
    await this.client.removeConnection(id.data);
  }

  async handle(request: Request, url: URL): Promise<Response | undefined> {
    if (![CONNECT_PATH, REMOVE_PATH, CALLBACK_PATH].includes(url.pathname)) return undefined;
    try {
      if (url.pathname === CONNECT_PATH) {
        if (request.method !== "POST") return methodNotAllowed();
        requireSameOrigin(request);
        // Reconnecting replaces an existing connection once the new one succeeds.
        const form = await readForm(request, { optional: true });
        const authorizationUrl = await this.startConnect(
          form.replaceConnectionId ? { replaces: form.replaceConnectionId } : {}, url.origin, "setup");
        return html(authorizationPage(authorizationUrl, "TrueLayer"));
      }
      if (url.pathname === REMOVE_PATH) {
        if (request.method !== "POST") return methodNotAllowed();
        requireSameOrigin(request);
        const form = await readForm(request);
        await this.remove(String(form.connectionId));
        return redirect("/setup?removed=1");
      }
      // Callback: the flow holds the PKCE verifier and optionally the connection to replace.
      if (request.method !== "GET") return methodNotAllowed();
      const { code, fields: [codeVerifier, replaces, ...extra], returnTo } =
        await readAuthorizationCallback(url, this.flows, "truelayer");
      if (extra.length > 0) throw invalidState();
      const parsedVerifier = z.string().regex(/^[A-Za-z0-9_-]{43,128}$/).parse(codeVerifier);
      const parsedReplaces = replaces === undefined ? undefined : z.uuid().parse(replaces);
      const newId = await this.client.completeAuthorization(code, `${url.origin}${CALLBACK_PATH}`, parsedVerifier);
      const renewed = parsedReplaces !== undefined && await this.replaceIfSameBank(parsedReplaces, newId);
      return redirect(connectedLocation(returnTo, renewed));
    } catch (error) {
      return setupErrorResponse(error);
    }
  }

  async section(_request: Request, url: URL): Promise<string> {
    return trueLayerSection(url, await this.client.listConnections());
  }

  /** Removes the previous connection only when the user reconnected the same bank. */
  private async replaceIfSameBank(previousId: string, newId: string): Promise<boolean> {
    const connections = await this.client.listConnections();
    const previous = connections.find(({ connectionId }) => connectionId === previousId);
    const current = connections.find(({ connectionId }) => connectionId === newId);
    if (previous?.providerId === undefined || previous.providerId !== current?.providerId) return false;
    // The new consent works, so the old one can go; its accounts would only be duplicates.
    await this.client.removeConnection(previousId).catch(() => undefined);
    return true;
  }
}

function trueLayerSection(url: URL, connections: TrueLayerConnectionSummary[], now = Date.now()): string {
  const items = connections
    .map((connection) => {
      const expiresAt = connection.consentExpiresAt === undefined ? Number.NaN : Date.parse(connection.consentExpiresAt);
      const daysLeft = Math.floor((expiresAt - now) / 86_400_000);
      const expiry = Number.isNaN(expiresAt)
        ? ""
        : expiresAt <= now
          ? " — consent EXPIRED: reconnect to resume access"
          : daysLeft < CONSENT_WARNING_DAYS
            ? ` — consent expires in ${daysLeft} day(s): reconnect soon`
            : ` — consent expires ${connection.consentExpiresAt!.slice(0, 10)}`;
      const label = `${connection.institution ?? "UK bank"} — connected ${connection.createdAt.slice(0, 10)}${expiry}`;
      const id = escapeHtml(connection.connectionId);
      return `<li>${escapeHtml(label)}<form method="post" action="${CONNECT_PATH}"><input type="hidden" name="replaceConnectionId" value="${id}"><button type="submit">Reconnect</button></form><form method="post" action="${REMOVE_PATH}"><input type="hidden" name="connectionId" value="${id}"><button type="submit">Remove</button></form></li>`;
    })
    .join("");
  return `<h2>UK banks (TrueLayer)</h2>
<p>Register this exact redirect URI in your TrueLayer Console app:</p>
<p><code>${escapeHtml(`${url.origin}${CALLBACK_PATH}`)}</code></p>
<h3>Connected banks</h3>
${connections.length === 0 ? "<p>No UK banks connected.</p>" : `<ul>${items}</ul>`}
<p>UK consent lasts 90 days. Use Reconnect before it expires: the old connection is removed once the new one works.</p>
<form method="post" action="${CONNECT_PATH}"><button type="submit">Connect a UK bank</button></form>`;
}
