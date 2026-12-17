import { bindings, defineConfig, exports } from "cf/config";
import { deployment } from "./deployment.ts";

// Every provider is optional, so its secrets are never declared for deploys:
// bindings.secret() marks a secret as required, and `cf deploy` would refuse to
// deploy without it. Deploys keep the secrets already set on the Worker.
// `cf dev` only loads declared secrets from .dev.vars, so in development they are
// declared; a missing one there is just a warning.
// Keep in sync with each provider's *_SECRETS in src/providers/*/config.ts. This file must
// not import Worker code: in `cf dev`, Vite cannot also load a module the config imports.
const OPTIONAL_SECRETS = [
	"ENABLE_BANKING_APPLICATION_ID",
	"ENABLE_BANKING_PRIVATE_KEY_PEM",
	"TRUELAYER_CLIENT_ID",
	"TRUELAYER_CLIENT_SECRET",
	"TOKEN_ENCRYPTION_KEY",
];

// The account, database, addresses and IDs of this deployment are in deployment.ts.

export default defineConfig(({ mode }) => ({
	accountId: deployment.accountId,
	worker: {
		name: deployment.workerName,
		compatibilityDate: "2026-12-03",
		compatibilityFlags: ["nodejs_compat"],
		entrypoint: "src/index.ts",
		// Worker-level Access protects every route, including workers.dev.
		// The in-code ctx.access check fails closed before that policy is attached.
		workersDev: true,
		previewUrls: false,
		// Code logs metadata only; financial payloads and upstream bodies are never logged.
		observability: {
			enabled: true,
			// No automatic request logs: they keep request headers (the owner's email and IP,
			// the Access token). The code logs its own metadata lines, one per MCP tool call.
			logs: { headSamplingRate: 1, invocationLogs: false },
			traces: { enabled: true, headSamplingRate: 0.01 },
		},
		// Simulates the platform-provided Access context only in local development.
		access: {
			dev: {
				aud: "local-development",
				identity: { email: "owner@example.invalid" },
			},
		},
		exports: {
			// The sync (src/store/sync-workflow.ts). Every six hours: the four
			// unattended reads a day banks allow per account, and no more. Sync now (on /setup, a one-time
			// link or the API) starts it too, with the owner present, which does not count against them.
			// Instances and their step results stay in the EU; steps return only counts.
			FinanceSync: exports.workflow({
				name: "finance-sync",
				schedules: ["20 5,11,17,23 * * *"],
				jurisdiction: "eu",
				defaultRetention: { successRetention: "3 days", errorRetention: "3 days" },
			}),
		},
		env: {
			SYNC_WORKFLOW: bindings.workflow({ name: "finance-sync", worker: deployment.workerName, exportName: "FinanceSync" }),
			// Everything the Worker keeps (stored history, bank connections, alert
			// markers), in the EU jurisdiction. Pinned by ID, so a deploy fails rather than
			// quietly creating an empty database if this one is ever missing. Its tables come
			// from migrations/, applied by `bun run deploy` before the Worker.
			FINANCE_DB: bindings.d1({ id: deployment.databaseId }),
			STORE_ENCRYPTION_KEY: mode === "development" || mode === "test"
				? bindings.secret()
				// The key that seals the stored history (src/store/) lives in the account's Secrets
				// Store, where no one can read it back; local runs use .dev.vars.
				: bindings.secretsStoreSecret({ storeId: deployment.secretsStoreId, secretName: deployment.storeKeySecretName }),
			// Payee categories (docs/payee-categories.md), from the Workers AI decision model,
			// through this AI Gateway; none when deployment.aiGatewayId is null. Tests provide their
			// own fake.
			...(mode === "test" || deployment.aiGatewayId === null ? {} : { AI: bindings.ai() }),
			AI_GATEWAY_ID: bindings.text(deployment.aiGatewayId ?? ""),
			// Error alerts (src/alerts.ts) through Cloudflare Email Sending: the binding can send only
			// from deployment.alerts.from and only to deployment.alerts.to, so the Worker cannot mail
			// anyone else; none when deployment.alerts is null. Tests provide their own fake sender.
			...(mode === "test" || deployment.alerts === null
				? {}
				: { ALERT_EMAIL: bindings.sendEmail({ destinationAddress: deployment.alerts.to, allowedSenderAddresses: [deployment.alerts.from] }) }),
			// The deployed version: part of the API's ETags, so a deploy that changes an answer is never served from the device's copy.
			CF_VERSION_METADATA: bindings.versionMetadata(),
			ALERT_EMAIL_TO: bindings.text(deployment.alerts?.to ?? ""),
			ALERT_EMAIL_FROM: bindings.text(deployment.alerts?.from ?? ""),
			ALERT_LINK: bindings.text(`${deployment.url}/setup`),
			...(mode === "development"
				? Object.fromEntries(OPTIONAL_SECRETS.map((name) => [name, bindings.secret()]))
				: {}),
			// The in-code owner check behind Access (src/lib/owner.ts) is required
			// in production, so a deploy refuses to go out without it. Unset in development and
			// tests, where the simulated Access identity decides.
			...(mode === "development" || mode === "test"
				? {}
				: { ACCESS_AUD: bindings.secret(), ACCESS_OWNER_EMAILS: bindings.secret() }),
		},
	},
}));
