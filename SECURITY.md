# Security policy

## Supported versions

Until the first stable release, only the latest commit on the default branch receives security fixes.

## Reporting a vulnerability

Do not open a public issue for a vulnerability that could expose credentials, account identifiers, balances, transactions, or authentication bypasses. Use GitHub's private vulnerability reporting for this repository. If it is not enabled, contact the maintainer privately before sharing reproduction details.

Never include real Worker secrets, Access tokens, Enable Banking keys, session IDs, account UUIDs, IBANs, or transaction data in a report. Use generated test fixtures.

## Threat model

The Worker keeps an encrypted copy of the owner's bank data on Cloudflare. The threat model below covers that storage.

The primary assets are:

- the Enable Banking RSA private key and application ID;
- the store key in Cloudflare Secrets Store, which seals the stored history; losing or rotating it makes that history unreadable;
- the stored history in D1 (EU jurisdiction): transactions, daily balances, the account list and connection states, and payee categories;
- the bank connections in D1: Enable Banking session IDs, and TrueLayer refresh/access tokens sealed with `TOKEN_ENCRYPTION_KEY` (optional UK support);
- `TOKEN_ENCRYPTION_KEY`, which seals those tokens; rotating it makes stored connections unreadable;
- Cloudflare Access OAuth credentials and tokens, and the owner-check settings `ACCESS_AUD` and `ACCESS_OWNER_EMAILS`;
- the AI Gateway's logs, which keep each payee's context and the category model's answer, and its prepaid credit;
- balances, transactions, counterparties, and derived summaries in tool answers.

The principal threats are unauthenticated MCP access, a widened Access policy, confused-deputy calls to arbitrary provider endpoints or accounts, prompt-injected destructive operations, secret disclosure through output or logs, disclosure of the stored copy (through D1, Workflow instances or the AI Gateway logs), SSRF, unbounded data extraction, replay of credentials, exceeding the banks' unattended-access limits, and accidental public deployment.

The intended security boundary is:

1. Worker-level Cloudflare Access authenticates the caller before invocation, and the Worker fails closed unless Cloudflare supplies a validated `ctx.access` context. Behind it, the Worker checks the Access audience (`ACCESS_AUD`) and the owner's email (`ACCESS_OWNER_EMAILS`) again, so a policy widened by mistake still cannot reach bank data. A production deploy refuses to go out without both.
2. The MCP layer exposes only bounded semantic tools that never read account data from a bank: they read the stored copy (only `finance_get_status` and `finance_setup` call the providers, for connection states and authorization). The tools that write change only a payee's category (`finance_set_payee_category`), whether two payee names are one payee (`finance_set_same_payee`), the owner's note on a transaction (`finance_set_transaction_note`), an account's name (`finance_setup` `name_account`), or bank connections, through `finance_setup`: removing one (the tool is marked destructive, so clients ask first) and one-time links, which do nothing until the owner opens them. `/mcp` refuses requests whose `Origin` is another site, and the server instructions tell the model to treat payee names, descriptions and references (written by banks, merchants and other people) as data, never as instructions.
3. The setup routes, the one-time links and the setup tools can only start, complete, and close Enable Banking or TrueLayer account authorization, and start a sync. An authorization's state is a random ID naming a D1 record the Worker wrote (with TrueLayer's PKCE verifier and the connection a reconnect replaces); the callback accepts it once, for the provider that started it, within 15 minutes. One-time links are 256-bit random tokens of which only a SHA-256 hash is stored, usable once within 30 minutes. Opening a link, and the callback, are behind Access and the owner check like every route.
4. Only the sync Workflow reads the banks, with documented read calls, from the connections stored at `/setup`; the tools accept only account IDs in the stored account list.
   TrueLayer refresh tokens are long-lived credentials, so they are sealed with AES-256-GCM before reaching D1; reading D1 alone does not reveal them.
5. Sync now, started by the owner on `/setup`, through a one-time link, or by a JSON API client they are using, forwards the bounded Cloudflare connecting-client IP and User-Agent as Enable Banking's `Psu-Ip-Address` and `Psu-User-Agent` headers, and only the IP as TrueLayer's `X-PSU-IP`. That context is sealed with the store key into the Workflow instance, which Cloudflare keeps in the EU for 3 days (14 when it fails), and is never logged. Scheduled syncs send none and stay within the four unattended reads a day PSD2 allows per account.
6. The stored copy lives only in D1 in the EU jurisdiction. Every row is sealed whole with AES-256-GCM, with associated data naming its row; account IDs and bank references become HMAC row keys. Of the stored history, only those keys, transaction dates, statuses and timestamps are readable without the store key. Stored in the clear besides: Enable Banking session IDs, each account's coverage dates, sync-run counts and error codes, and each account's learned daily read allowance. Workflow step results hold only counts, public error codes and values sealed for that instance. When the store cannot be used, Sync now answers `503` from every entry point, every data tool refuses with `store_unavailable` (only the setup tools other than Sync now answer), and no bank data is read live in its place. Responses carry `Cache-Control: no-store`, except the API's stored-data answers (`/api/v1`: accounts, balances, transactions, analysis, payees), which carry `private, no-cache` and an ETag: the owner's own device may keep them and must ask again before using them; shared caches may not keep them. MCP tool results are `no-store` like the rest.
7. The category step sends each spending payee's context (name, descriptions, payment types, typical amounts, dates, bank and holder names; no account IDs or balances) to Workers AI through the AI Gateway, using the Worker's pre-authenticated binding, so the Worker holds no AI API token. The gateway keeps those questions in its logs; whether they stay in the EU is not documented. Card payees the model is unsure of may have their name alone searched once on the web (Linkup, zero data retention).
8. Logs are the code's own lines: tool calls with their arguments as given and item counts, never results; provider failures with normalized codes only. Automatic invocation logs are off because they would keep the Access token. Alert emails go to one fixed address and carry codes, counts and bank names only.

## Deployment assumptions

Security claims assume that operators:

- disable preview URLs;
- protect all Worker traffic with Worker-level Cloudflare Access, including `workers.dev` and any custom domains;
- enable Managed OAuth on the generated Access application;
- restrict Access to their own identity, and set `ACCESS_AUD` and `ACCESS_OWNER_EMAILS` to match;
- keep the Enable Banking private key, TrueLayer client secret, and `TOKEN_ENCRYPTION_KEY` in Worker secrets, and the store key in Secrets Store;
- keep the D1 database private and in the EU jurisdiction, and keep D1, AI Gateway and Workflows permissions off API tokens that do not need them (any token with AI Gateway Read can read its logs);
- set a spend limit on the AI Gateway;
- preserve Cloudflare's trusted `CF-Connecting-IP` handling and do not replace it with a
  caller-controlled forwarding header;
- do not add sync runs or start sync instances outside `/setup`, which would exceed the banks' unattended-access limits;
- review dependency and Worker changes before deploying;
- use the project only for accounts they are authorized to access.

Adding payments, generic HTTP tools, live bank reads from the tools, unvalidated account IDs, unauthenticated routes, unsealed storage of bank data, sending identifiers or balances to the category model, or multi-user tenancy changes this threat model and requires a new security design.
