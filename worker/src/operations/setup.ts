// Setup as operations: the Worker's state, bank connections, and the steps that need the
// owner in a browser (logging in at a bank, Sync now), handed over as one-time links.
//
// The MCP tools and the API split setup differently. Setup happens a few times a year, so
// MCP clients get two tools that stay out of the way of the data tools: finance_get_status
// (everything to read) and finance_setup (everything that changes, by action). The API keeps
// one REST route per step. Both run the same SetupActions underneath.
//
// Neither names a provider: the Worker picks it, by country to connect a bank and by the
// connection to renew or remove one. Problems are kinds with one meaning each, not the
// providers' own error codes; the raw codes stay in the logs and on /setup.
import { z } from "zod";
import { PublicError } from "../errors";
import { psuTypeSchema, setupConnectionSchema } from "../finance";
import { operation, SYNC_OUTCOMES, type OperationContext } from "./operation";
import { setAccountName } from "./records";

// The schemas below also type SetupActions (./operation.ts), so what the operations promise
// and what the setup actions return are one definition.

/** A one-time link, as the connect, renew and sync steps return it. */
export const setupLinkSchema = z.object({
  link: z.string().describe("One-time URL for the owner to open in a browser; behind the same login as everything else"),
  expiresAt: z.string().describe("The link stops working at this time (ISO 8601), or once opened"),
});

const countrySchema = z.string().trim().length(2).transform((value) => value.toUpperCase());
const connectionIdSchema = z.string().trim().min(1).max(100).describe("connectionId from finance_get_status connections");

/** What can go wrong, as a kind with one meaning and one remedy, rather than a provider's code. */
export const problemSchema = z.enum(["consent_ended", "worker_credentials_wrong", "bank_limit_reached", "temporary", "no_bank_connected", "too_many_accounts", "other"]);
export type Problem = z.infer<typeof problemSchema>;

const PROBLEM_OF_CODE: Record<string, Problem> = {
  provider_reauthorization_required: "consent_ended",
  provider_token_rejected: "consent_ended",
  provider_access_denied: "consent_ended",
  provider_auth_failed: "worker_credentials_wrong",
  configuration_invalid: "worker_credentials_wrong",
  not_configured: "worker_credentials_wrong",
  provider_rate_limited: "bank_limit_reached",
  aspsp_rate_limited: "bank_limit_reached",
  provider_too_many_requests: "bank_limit_reached",
  provider_request_limit_exceeded: "bank_limit_reached",
  provider_timeout: "temporary",
  provider_error: "temporary",
  provider_response_invalid: "temporary",
  setup_required: "no_bank_connected",
  provider_account_limit_exceeded: "too_many_accounts",
};

/** The kind of problem a public error code is. */
export function problemOf(code: string): Problem {
  return PROBLEM_OF_CODE[code] ?? (code.startsWith("upstream_") ? "temporary" : "other");
}

/** Each kind once, in a stable order. */
export function problemsOf(codes: readonly string[]): Problem[] {
  const found = new Set(codes.map(problemOf));
  return problemSchema.options.filter((problem) => found.has(problem));
}

// Remedies in brief; the bank-connections skill has the full table.
const PROBLEMS_HELP = "consent_ended (renew that connection); worker_credentials_wrong (no bank login fixes it: the owner fixes the Worker's secrets in Cloudflare); bank_limit_reached and temporary (the next scheduled sync retries); no_bank_connected; too_many_accounts (remove connections no longer needed); other (the /setup page says more).";

/** The Worker's own state. */
export const setupStatusSchema = z.object({
  store: z.union([
    z.object({
      available: z.literal(true),
      accountsStored: z.number().int(),
      coveredFrom: z.string().optional().describe("The earliest stored day across accounts"),
      lastSync: z.object({
        finishedAt: z.string().describe("When the last sync finished (ISO 8601)"),
        trigger: z.enum(["scheduled", "manual"]),
        problems: z.array(problemSchema).describe("What went wrong in it, if anything"),
      }).optional(),
      staleAccounts: z.array(z.object({
        accountId: z.string(),
        institution: z.string(),
        lastSyncedAt: z.string().optional().describe("When the account was last read (ISO 8601); absent when never"),
      })).describe("Accounts not read for over 24 hours, or never. Empty means every account is up to date: banks that allow fewer reads a day are read less often, which is normal and not listed"),
    }),
    z.object({ available: z.literal(false), failure: z.string(), help: z.string() }),
  ]),
  providers: z.array(z.object({ label: z.string(), configured: z.boolean() })).describe("Which banks this Worker can connect"),
  providerConfiguration: z.enum(["valid", "invalid"]).describe("invalid: a provider's secrets are set but wrong, so no bank can be read until the owner fixes them in Cloudflare"),
  alerts: z.object({ configured: z.boolean() }),
  setupPage: z.string().describe("The /setup page, for anything the tools cannot do"),
});

/** A connection as agents and apps see it: what to act on, without the provider behind it. */
export const connectionSchema = setupConnectionSchema.omit({ provider: true, accountCount: true });

/** Every connection, and the banks that could not be read. */
export const connectionsSchema = z.object({
  connections: z.array(connectionSchema),
  errors: z.array(z.object({
    banks: z.string().describe("Which banks could not be read, such as UK banks"),
    problem: problemSchema,
  })),
});

/** What connecting a bank takes. */
export const connectInputSchema = z.object({
  country: countrySchema.describe("The bank's country, as an ISO 3166 code such as IT or GB"),
  bank: z.string().trim().min(1).max(100).optional().describe("The bank's name, or part of it. Not needed in the UK, where the owner picks the bank on the page the link opens"),
  psuType: psuTypeSchema.optional().describe("personal (the default) or business"),
});

/** A link to connect, or the banks a name fits when it fits more than one. */
export const connectResultSchema = z.object({
  result: z.enum(["link", "choose_bank"]),
  link: setupLinkSchema.shape.link.optional(),
  expiresAt: setupLinkSchema.shape.expiresAt.optional(),
  banks: z.array(z.string()).optional().describe("choose_bank: the banks whose name fits, up to 50; empty when none does"),
  total: z.number().int().optional().describe("choose_bank: how many banks fit before the limit"),
});

// The API's setup steps, one route each (src/api/). MCP clients get them through
// finance_get_status and finance_setup, below.

export const listConnections = operation({
  name: "finance_list_connections",
  title: "List bank connections",
  description: "Every bank connection, read live (not from the last sync), with its state, consent expiry, connectionId and the accounts it gave at the last sync. Banks that could not be read are listed in errors.",
  input: z.strictObject({}),
  output: connectionsSchema,
  run: async ({ setup }) => publicConnections(await setup.connections()),
});

export const listBanks = operation({
  name: "finance_list_banks",
  title: "List banks to connect",
  description: "The banks that can be connected in a country, by exact name. Filter with query: a country has hundreds. Refused for the UK, where the owner picks the bank on the page the connect link opens.",
  input: z.object({
    country: countrySchema.describe("ISO 3166 country code, such as IT"),
    psuType: psuTypeSchema.default("personal").describe("Personal or business accounts"),
    query: z.string().trim().min(1).max(100).optional().describe("Case-insensitive part of the bank's name"),
    limit: z.number().int().min(1).max(200).default(50),
  }),
  output: z.object({
    banks: z.array(z.string()),
    total: z.number().int().describe("Banks matching before limit"),
  }),
  async run({ setup }, { country, psuType, query, limit }) {
    const matching = await setup.banks({ country, psuType, query });
    return { banks: matching.slice(0, limit), total: matching.length };
  },
});

export const connectBank = operation({
  name: "finance_connect_bank",
  title: "Connect a bank",
  description: "A one-time link that takes the owner to a bank to connect it, or, when the name fits more than one bank, those banks (choose_bank).",
  input: connectInputSchema,
  output: connectResultSchema,
  effect: "creates",
  run: ({ setup }, input) => setup.connect(input),
});

export const renewConnection = operation({
  name: "finance_renew_connection",
  title: "Renew a bank connection",
  description: "A one-time link that renews a connection's consent at its bank, keeping its history; the old connection goes once the new one works.",
  input: z.object({ connectionId: connectionIdSchema }),
  output: setupLinkSchema,
  effect: "creates",
  run: ({ setup }, { connectionId }) => setup.renewLink(connectionId),
});

export const removeConnection = operation({
  name: "finance_remove_connection",
  title: "Remove a bank connection",
  description: "Remove one bank connection. At the next sync its accounts leave the account list and their stored history is deleted. This cannot be undone.",
  input: z.object({ connectionId: connectionIdSchema }),
  output: z.object({ removed: z.literal(true) }),
  effect: "destructive",
  async run({ setup }, { connectionId }) {
    await setup.removeConnection(connectionId);
    return { removed: true as const };
  },
});

export const syncNow = operation({
  name: "finance_sync_now",
  title: "Sync now",
  description: "A one-time link that starts Sync now from the owner's browser, so the banks see the owner present and do not count it against their daily unattended reads. It reads the last two weeks from every bank; full reads all shared history again.",
  input: z.object({
    full: z.boolean().default(false).describe("Read every bank's shared history again"),
  }),
  output: setupLinkSchema,
  effect: "creates",
  run: ({ setup }, { full }) => setup.syncLink(full),
});

/** The Worker's state with every connection: what finance_get_status and GET /status return. */
export const getStatus = operation({
  name: "finance_get_status",
  title: "Get setup status",
  description: [
    "The Worker's own state and every bank connection. Use it first when data looks stale or missing.",
    "- store: whether the stored history works (or why not), what it holds and from when, the last sync's problems, and staleAccounts: accounts not read for over 24 hours (empty means all are up to date).",
    "- connections: read live, each with its state, consent expiry, connectionId and accounts. expired and needs_reconnect ones give no data until renewed with finance_setup; expiring_soon ones still work. connectionErrors: banks that could not be read just now.",
    "- providers and providerConfiguration: which banks can be connected, and whether the Worker's own credentials work.",
    `Problems: ${PROBLEMS_HELP}`,
  ].join("\n"),
  input: z.strictObject({}),
  output: setupStatusSchema.extend({
    connections: connectionsSchema.shape.connections,
    connectionErrors: connectionsSchema.shape.errors,
  }),
  async run({ setup }) {
    const [status, listed] = await Promise.all([
      setup.status(),
      setup.connections().catch((error: unknown) => {
        // Invalid provider secrets: status says so, and there are no connections to read.
        if (error instanceof PublicError && error.code === "configuration_invalid") return { connections: [], errors: [] };
        throw error;
      }),
    ]);
    const { connections, errors } = publicConnections(listed);
    return { ...status, connections, connectionErrors: errors };
  },
});

/** Connections without their provider, and read failures as problems. */
function publicConnections({ connections, errors }: Awaited<ReturnType<OperationContext["setup"]["connections"]>>): z.input<typeof connectionsSchema> {
  return {
    connections: connections.map(({ provider: _provider, accountCount: _count, ...connection }) => connection),
    errors: errors.map(({ banks, code }) => ({ banks, problem: problemOf(code) })),
  };
}

const SETUP_ACTIONS = ["connect", "renew", "remove", "sync", "name_account"] as const;

/** Which fields each finance_setup action needs. */
function requireSetupFields(input: { action: (typeof SETUP_ACTIONS)[number]; connectionId?: string | undefined; country?: string | undefined; accountId?: string | undefined; name?: string | null | undefined }, context: z.RefinementCtx): void {
  const need = (field: "connectionId" | "country" | "accountId" | "name") => {
    if (input[field] === undefined) context.addIssue({ code: "custom", path: [field], message: `${input.action} needs ${field}` });
  };
  if (input.action === "connect") need("country");
  if (input.action === "renew" || input.action === "remove") need("connectionId");
  if (input.action === "name_account") {
    need("accountId");
    need("name");
  }
}

/** Every setup step that changes something, as one MCP tool; the API serves each as its own route. */
export const setup = operation({
  name: "finance_setup",
  title: "Connect, renew, remove or sync banks; name accounts",
  description: [
    "Change the owner's bank connections or account names, or start a sync: only when the owner asks, or agrees to renew a connection that stopped working.",
    "- connect: country, and bank (its name or part of it; not needed in the UK). psuType business only for a business account. result choose_bank: the name fits the banks listed; ask which, then call again with the exact name.",
    "- renew: connectionId from finance_get_status. Keeps the history.",
    "- remove: connectionId. Cannot be undone: at the next sync its accounts and their stored history are deleted; to keep using the bank, renew instead. If several connections could match, ask which.",
    "- sync: reads the last two weeks from every bank with the owner present; full true reads all shared history again.",
    "- name_account: accountId from finance_list_accounts, and name: the account's, without the bank's (\"Pro\", shown as Revolut Pro); null clears it. Every tool and the app then show it as the account's nickname, also after its bank is reconnected.",
    "connect, renew and sync return a one-time link (result link): show it as it is; only the owner can open it, once, within 30 minutes. After connect or renew they press Sync now on the page they return to; until then the bank's accounts do not show.",
    "A client that shows URL elicitations gets sync without the link: it shows the owner the link and waits; the result is synced, already_syncing (another sync was running), or an error saying what went wrong.",
  ].join("\n"),
  input: z.object({
    action: z.enum(SETUP_ACTIONS),
    connectionId: connectionIdSchema.optional().describe("renew, remove: connectionId from finance_get_status connections"),
    country: connectInputSchema.shape.country.optional().describe("connect: the bank's country, as an ISO 3166 code such as IT or GB"),
    bank: connectInputSchema.shape.bank.describe("connect: the bank's name, or part of it; not needed in the UK"),
    psuType: connectInputSchema.shape.psuType.describe("connect: personal (the default) or business"),
    full: z.boolean().default(false).describe("sync: read every bank's shared history again"),
    accountId: setAccountName.input.shape.accountId.optional().describe("name_account: accountId from finance_list_accounts"),
    name: setAccountName.input.shape.name.optional().describe("name_account: the name, up to 40 characters, or null to clear it"),
  }).superRefine(requireSetupFields),
  output: connectResultSchema.extend({
    result: z.enum(["link", "removed", "choose_bank", "named", ...SYNC_OUTCOMES]),
    name: z.string().nullable().optional().describe("named: the account's name now, null when cleared"),
  }),
  effect: "destructive",
  async run(context, { action, connectionId, country, bank, psuType, full, accountId, name }) {
    const { setup } = context;
    switch (action) {
      case "name_account": {
        const named = await setAccountName.run(context, { accountId: accountId!, name: name! });
        return { result: "named" as const, name: named.name };
      }
      case "sync":
        return { result: "link" as const, ...await setup.syncLink(full) };
      case "renew":
        return { result: "link" as const, ...await setup.renewLink(connectionId!) };
      case "remove":
        await setup.removeConnection(connectionId!);
        return { result: "removed" as const };
      case "connect":
        return setup.connect({ country: country!, ...(bank === undefined ? {} : { bank }), ...(psuType === undefined ? {} : { psuType }) });
    }
  },
});
