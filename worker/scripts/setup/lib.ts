// The parts of `bun run setup` (scripts/setup.ts) that decide things without calling Cloudflare:
// rewriting deployment.ts and the iOS app's Deployment.swift, the Access application, and input
// checks. Kept apart so they are tested (lib.test.ts).
import { createPrivateKey } from "node:crypto";
import type { Deployment } from "../../deployment.ts";

/** The values deployment.ts ships with; a field still holding one has not been set up. */
export const PLACEHOLDERS = {
  accountId: "00000000000000000000000000000000",
  url: "https://finance.your-subdomain.workers.dev",
  databaseId: "00000000-0000-4000-8000-000000000000",
  secretsStoreId: "00000000000000000000000000000000",
  alertsTo: "you@example.com",
  alertsFrom: "alerts@example.com",
  workerHost: "finance.your-subdomain.workers.dev",
  accessTeamDomain: "your-team.cloudflareaccess.com",
} as const;

/** Redirect URIs MCP clients and the iOS app sign in with; Access refuses any other (localhost and loopback aside). */
export const DEFAULT_REDIRECT_URIS = [
  "https://claude.ai/api/mcp/auth_callback",
  "https://claude.com/api/mcp/auth_callback",
  "https://chatgpt.com/connector/oauth/*",
  "personalfinance://oauth/callback",
];

/** Stands in for ACCESS_AUD until Access exists; the Worker refuses every request while it is set. */
export const ACCESS_AUD_PENDING = "set-by-setup-after-access";

export const isSet = (value: string, placeholder: string): boolean => value !== "" && value !== placeholder;

/** Replaces the `export const deployment` object in deployment.ts, keeping its comments and interface. */
export function withDeployment(source: string, deployment: Deployment): string {
  const start = source.indexOf("export const deployment: Deployment = {");
  const end = source.indexOf("\n};", start);
  if (start === -1 || end === -1) throw new Error("deployment.ts no longer has the shape setup expects; edit it by hand.");
  const field = (name: string, value: string | null) => `\t${name}: ${value === null ? "null" : JSON.stringify(value)},`;
  const alerts = deployment.alerts === null
    ? "\talerts: null,"
    : `\talerts: {\n\t\tto: ${JSON.stringify(deployment.alerts.to)},\n\t\tfrom: ${JSON.stringify(deployment.alerts.from)},\n\t},`;
  const body = [
    "export const deployment: Deployment = {",
    field("accountId", deployment.accountId),
    field("workerName", deployment.workerName),
    field("url", deployment.url),
    field("databaseId", deployment.databaseId),
    field("secretsStoreId", deployment.secretsStoreId),
    field("storeKeySecretName", deployment.storeKeySecretName),
    alerts,
    field("aiGatewayId", deployment.aiGatewayId),
  ].join("\n");
  return source.slice(0, start) + body + source.slice(end);
}

/** Sets one `static let name = "…"` in the iOS app's Deployment.swift. */
export function withSwiftConstant(source: string, name: string, value: string): string {
  const pattern = new RegExp(`(static let ${name} = )"[^"]*"`);
  if (!pattern.test(source)) throw new Error(`Deployment.swift has no ${name}; edit it by hand.`);
  return source.replace(pattern, `$1${JSON.stringify(value)}`);
}

export interface AccessApplicationInput {
  name: string;
  workerId: string;
  ownerEmails: string[];
  redirectUris: string[];
}

/**
 * The Access application "Protect this Worker behind Access" makes, with Managed OAuth on: MCP
 * clients and the iOS app register themselves and sign in with PKCE. Only the owner's emails pass
 * its policy. The binding cookie stays off: with it, Access refuses MCP clients' OAuth requests.
 */
export function accessApplication({ name, workerId, ownerEmails, redirectUris }: AccessApplicationInput) {
  return {
    type: "self_hosted",
    name,
    destinations: [{ type: "worker", worker_id: workerId }],
    session_duration: "24h",
    same_site_cookie_attribute: "lax",
    enable_binding_cookie: false,
    policies: [{ name: "Owner", decision: "allow", include: ownerEmails.map((email) => ({ email: { email } })) }],
    oauth_configuration: {
      enabled: true,
      grant: { session_duration: "1440h" },
      dynamic_client_registration: {
        enabled: true,
        allowed_uris: redirectUris,
        allow_any_on_localhost: true,
        allow_any_on_loopback: true,
      },
    },
  };
}

interface ListedApplication {
  id?: string;
  aud?: string;
  destinations?: Array<{ type?: string; worker_id?: string }>;
}

/** The Access application that protects this Worker, among the account's. */
export function workerApplication<T extends ListedApplication>(applications: T[], workerId: string): T | undefined {
  return applications.find(({ destinations }) =>
    (destinations ?? []).some(({ type, worker_id }) => type === "worker" && worker_id === workerId));
}

/** "https://finance.example.workers.dev" from `cf workers get`'s subdomain.url, without a trailing slash. */
export function workerUrl(subdomainUrl: string): string {
  const url = new URL(subdomainUrl);
  if (url.protocol !== "https:") throw new Error(`Unexpected Worker URL: ${subdomainUrl}`);
  return url.origin;
}

/** The private key as PKCS#8 PEM, which the Worker imports: OpenSSL may write the older RSA form. */
export function pkcs8(pem: string): string {
  return createPrivateKey(pem).export({ type: "pkcs8", format: "pem" }).toString();
}

export const isUuid = (value: string) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
export const isEmail = (value: string) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
/** Worker names: lower case letters, digits and dashes, as workers.dev hosts allow. */
export const isWorkerName = (value: string) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(value);
