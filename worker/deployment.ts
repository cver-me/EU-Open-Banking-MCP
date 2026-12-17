// Everything that ties this Worker to one Cloudflare account and one owner. `bun run setup`
// fills it in (scripts/setup.ts); by hand, replace every placeholder below with your own values
// (README.md, "Installation"). A deployment changes this file and nothing else in the Worker (the
// iOS app has its own, ios/Finance/Core/Deployment.swift). Secrets are not here: see
// .dev.vars.example and cloudflare.config.ts.
//
// Read by cloudflare.config.ts and the scripts only, never by Worker code (in `cf dev`, Vite
// cannot load a module both import): values the Worker needs reach it as bindings.

export interface Deployment {
	/** The Cloudflare account that hosts the Worker. Needed when your cf login sees more than one account: cf won't pick one in non-interactive mode. */
	accountId: string;
	workerName: string;
	/** Where the Worker is served: alert emails link to its /setup page. */
	url: string;
	/** The D1 database for everything the Worker keeps, pinned by ID so a deploy fails rather than create an empty one. */
	databaseId: string;
	/** The Secrets Store holding the key that seals the stored history; local runs use .dev.vars. */
	secretsStoreId: string;
	storeKeySecretName: string;
	/** Error alerts through Cloudflare Email Sending: the binding sends only from `from` and only to `to`. null: no alert emails. */
	alerts: { to: string; from: string } | null;
	/** The AI Gateway every Workers AI call goes through (logs on, no cache). null: no payee categories. */
	aiGatewayId: string | null;
}

export const deployment: Deployment = {
	accountId: "00000000000000000000000000000000",
	workerName: "finance",
	url: "https://finance.your-subdomain.workers.dev",
	databaseId: "00000000-0000-4000-8000-000000000000",
	secretsStoreId: "00000000000000000000000000000000",
	storeKeySecretName: "finance-store-encryption-key",
	alerts: {
		to: "you@example.com",
		from: "alerts@example.com",
	},
	aiGatewayId: "finance",
};
