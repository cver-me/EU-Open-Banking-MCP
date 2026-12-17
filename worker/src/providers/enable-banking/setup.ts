import { z } from "zod";
import { PublicError } from "../../errors";
import { psuTypeSchema } from "../../finance";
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
import { invalidState, type ReturnTo, type SetupFlows } from "../../setup-flows";
import type { ConnectRequest, InstitutionFilter, ProviderSetup, SetupConnection } from "../types";
import type { EnableBankingClient } from "./client";

// Paths predate multi-provider support and are registered in users' Enable Banking apps: keep them.
const CONNECT_PATH = "/setup/connect";
const REMOVE_PATH = "/setup/remove";
const CALLBACK_PATH = "/callback";

const connectSchema = z.object({
  institution: z.string().trim().min(1).max(100),
  country: z.string().trim().length(2).transform((value) => value.toUpperCase()),
  psuType: psuTypeSchema,
  // Reconnecting: the session this new consent replaces once it succeeds.
  replaceSessionId: z.uuid().optional(),
});
const institutionFilterSchema = connectSchema.omit({ institution: true, replaceSessionId: true });

export class EnableBankingSetup implements ProviderSetup {
  constructor(
    private readonly client: EnableBankingClient,
    private readonly flows: SetupFlows,
  ) {}

  async startConnect(request: ConnectRequest, origin: string, returnTo: ReturnTo): Promise<string> {
    const { replaceSessionId, ...input } = connectSchema.parse({
      institution: request.institution,
      country: request.country,
      psuType: request.psuType,
      replaceSessionId: request.replaces,
    });
    const state = await this.flows.start("enable_banking", replaceSessionId === undefined ? [] : [replaceSessionId], returnTo);
    return this.client.startAuthorization(input, `${origin}${CALLBACK_PATH}`, state);
  }


  connections(): Promise<SetupConnection[]> {
    return this.client.connectionDetails();
  }

  async remove(connectionId: string): Promise<void> {
    const id = z.uuid().safeParse(connectionId);
    if (!id.success) throw new PublicError("No such connection.", "unknown_session");
    await this.client.removeConnection(id.data);
  }

  institutions(filter: InstitutionFilter): Promise<string[]> {
    return this.client.listInstitutions(filter);
  }

  async handle(request: Request, url: URL): Promise<Response | undefined> {
    if (![CONNECT_PATH, REMOVE_PATH, CALLBACK_PATH].includes(url.pathname)) return undefined;
    try {
      if (url.pathname === CONNECT_PATH) {
        if (request.method !== "POST") return methodNotAllowed();
        requireSameOrigin(request);
        const form = await readForm(request);
        const authorizationUrl = await this.startConnect({
          institution: form.institution,
          country: form.country,
          psuType: psuTypeSchema.safeParse(form.psuType).data,
          replaces: form.replaceSessionId,
        }, url.origin, "setup");
        return html(authorizationPage(authorizationUrl, "Enable Banking"));
      }
      if (url.pathname === REMOVE_PATH) {
        if (request.method !== "POST") return methodNotAllowed();
        requireSameOrigin(request);
        const form = await readForm(request);
        await this.remove(String(form.sessionId));
        return redirect("/setup?removed=1");
      }
      // Callback: the flow holds, when reconnecting, the session to replace.
      if (request.method !== "GET") return methodNotAllowed();
      const { code, fields: [replaces, ...extra], returnTo } = await readAuthorizationCallback(url, this.flows, "enable_banking");
      if (extra.length > 0) throw invalidState();
      const parsedReplaces = replaces === undefined ? undefined : z.uuid().parse(replaces);
      const newSessionId = await this.client.completeAuthorization(code);
      const renewed = parsedReplaces !== undefined && await this.replaceIfSameBank(parsedReplaces, newSessionId);
      return redirect(connectedLocation(returnTo, renewed));
    } catch (error) {
      return setupErrorResponse(error);
    }
  }

  /**
   * Removes the previous session only when the new consent is for the same bank, country
   * and account type. Its accounts are the same accounts (matched by identification hash),
   * so the stored history carries over.
   */
  private async replaceIfSameBank(previousId: string, newId: string): Promise<boolean> {
    if (previousId === newId) return false;
    const connections = await this.client.listConnections();
    const previous = connections.find(({ sessionId }) => sessionId === previousId);
    const current = connections.find(({ sessionId }) => sessionId === newId);
    if (previous?.institution === undefined || current?.status !== "AUTHORIZED" ||
        previous.institution !== current.institution || previous.country !== current.country ||
        previous.psuType !== current.psuType) {
      return false;
    }
    await this.client.removeConnection(previousId).catch(() => undefined);
    return true;
  }

  async section(request: Request, url: URL): Promise<string> {
    const filter = institutionFilterSchema.safeParse({
      country: url.searchParams.get("country") ?? detectedCountry(request),
      psuType: url.searchParams.get("psuType") ?? "personal",
    });
    const selected = filter.success ? filter.data : undefined;
    const [connections, institutions] = await Promise.all([
      this.client.listConnections(),
      // A failing bank list must not hide the rest of the setup page.
      selected === undefined ? Promise.resolve([]) : this.client.listInstitutions(selected).catch(() => undefined),
    ]);
    const connectionItems = connections
      .map((connection) => {
        const consent = connection.validUntil === undefined ? "" : ` — consent until ${connection.validUntil.slice(0, 10)}`;
        const label = connection.institution
          ? `${connection.institution} (${connection.country}) — ${connection.psuType} — ${connection.status} — ${connection.accountCount ?? 0} account(s)${consent}`
          : `Session ${connection.sessionId.slice(0, 8)}… — ${connection.status}`;
        // Reconnect asks the same bank for a new consent (for longer history, or before
        // this one expires); the old session is removed once the new one works.
        const reconnect = connection.institution === undefined || connection.country === undefined || connection.psuType === undefined
          ? ""
          : `<form method="post" action="${CONNECT_PATH}"><input type="hidden" name="institution" value="${escapeHtml(connection.institution)}"><input type="hidden" name="country" value="${escapeHtml(connection.country)}"><input type="hidden" name="psuType" value="${escapeHtml(connection.psuType)}"><input type="hidden" name="replaceSessionId" value="${escapeHtml(connection.sessionId)}"><button type="submit">Reconnect</button></form>`;
        return `<li>${escapeHtml(label)}${reconnect}<form method="post" action="${REMOVE_PATH}"><input type="hidden" name="sessionId" value="${escapeHtml(connection.sessionId)}"><button type="submit">Remove</button></form></li>`;
      })
      .join("");
    const institutionOptions = (institutions ?? [])
      .map((name) => `<option value="${escapeHtml(name)}">${escapeHtml(name)}</option>`)
      .join("");
    const country = selected?.country ?? "";
    const psuType = selected?.psuType ?? "personal";
    const bankPicker = selected === undefined
      ? "<p>Choose a country and account type to load supported banks.</p>"
      : institutions === undefined
        ? "<p>Enable Banking could not load the bank list. Try again shortly.</p>"
        : institutions.length === 0
          ? "<p>No supported banks found for this selection.</p>"
          : `<form method="post" action="${CONNECT_PATH}"><input type="hidden" name="country" value="${escapeHtml(country)}"><input type="hidden" name="psuType" value="${escapeHtml(psuType)}"><p><label>Bank <select name="institution" required>${institutionOptions}</select></label></p><button type="submit">Continue to bank</button></form>`;

    return `<h2>EU banks (Enable Banking)</h2>
<p>Register this exact callback URL in your Enable Banking application:</p>
<p><code>${escapeHtml(`${url.origin}${CALLBACK_PATH}`)}</code></p>
<h3>Connected banks</h3>
${connections.length === 0 ? "<p>No banks connected.</p>" : `<ul>${connectionItems}</ul>`}
<h3>Connect a bank</h3>
<form method="get" action="/setup">
<p><label>Country <input name="country" required minlength="2" maxlength="2" value="${escapeHtml(country)}" placeholder="IT"></label></p>
<p><label>Account type <select name="psuType"><option value="personal"${psuType === "personal" ? " selected" : ""}>Personal</option><option value="business"${psuType === "business" ? " selected" : ""}>Business</option></select></label></p>
<button type="submit">Show banks</button>
</form>
${bankPicker}`;
  }
}

function detectedCountry(request: Request): string {
  const country = request.cf?.country;
  return typeof country === "string" && country !== "T1" ? country : "";
}
