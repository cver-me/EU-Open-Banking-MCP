// Everything that ties this Worker to one Cloudflare account and one owner. Replace every
// placeholder below with your own values (README.md, "Installation"); a deployment changes this file
// and nothing else in the Worker (the iOS app has its own,
// ios/Finance/Core/Deployment.swift). Secrets are not here: see .dev.vars.example and
// cloudflare.config.ts.
//
// Read by cloudflare.config.ts and scripts/migrate.ts only, never by Worker code (in
// `cf dev`, Vite cannot load a module both import): values the Worker needs reach it as
// bindings.

export const deployment = {
	/** The Cloudflare account that hosts the Worker. Needed when your cf login sees more than one account: cf won't pick one in non-interactive mode. */
	accountId: "00000000000000000000000000000000",
	workerName: "finance",
	/** Where the Worker is served: alert emails link to its /setup page. */
	url: "https://finance.your-subdomain.workers.dev",
	/** The D1 database for everything the Worker keeps, pinned by ID so a deploy fails rather than create an empty one. */
	databaseId: "00000000-0000-4000-8000-000000000000",
	/** The Secrets Store holding the key that seals the stored history; local runs use .dev.vars. */
	secretsStoreId: "00000000000000000000000000000000",
	storeKeySecretName: "finance-store-encryption-key",
	/** Error alerts through Cloudflare Email Sending: the binding sends only from `from` and only to `to`. */
	alerts: {
		to: "you@example.com",
		from: "alerts@example.com",
	},
	/** The AI Gateway every Workers AI call goes through (logs on, no cache). */
	aiGatewayId: "finance",
} as const;
