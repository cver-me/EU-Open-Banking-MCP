# Why v2 keeps a copy of your history

v1 (the `v1` tag, commit `767686a`, November 2026) was a stateless proxy: every tool call read the banks live, a Durable Object kept bank reads in memory for a few minutes, and nothing financial was ever written to storage. v2 keeps an encrypted copy of the history in D1, fills it from the banks on a schedule, and answers every tool from that copy. No tool reads account data from a bank.

That is a real trade-off, not a refinement: v1's strongest property was that it stored no financial data. This page explains why running v1 against real accounts for a few weeks made that property not worth keeping, and what v2 does to contain the cost.

## What went wrong with live reads

**Banks share about 90 days.** Ask for two years and most banks answer with roughly 90 days of transactions, and some share older history only in the minutes after you log in. A live proxy can therefore never answer "how did this year compare to last year" or find a yearly subscription: the data is gone before anyone asks. Only a copy kept from the first read onward accumulates history past 90 days.

**PSD2 rations unattended reads.** Without the owner present, a bank allows at most four reads a day per account (the consent's `frequencyPerDay`), and some banks count every transactions call and every balances call against it. One agent answer typically calls three to five tools; a few questions in a day exhausted an account, and the bank then refused with `429` until the next day. v1's in-memory cache softened this within a five-minute window but could not fix it. In v2 only the sync reads banks: four scheduled runs a day per account, spaced to fit each bank's real allowance (learned from its refusals), plus Sync now, which carries the owner's presence and does not count.

**Answers were slow and often incomplete.** A live answer paged through every account at every bank within a page budget, so totals were frequently lower bounds (`complete: false` because a page limit was hit or one bank timed out), and agents had to reason about `providerErrors`, cursors and partial scans. From the stored copy, a tool call is one D1 round trip (a cash-flow answer went from about 800 ms to 140 ms), and coverage is exact: `history_unavailable` says, account by account, which days a bank never shared, and `not_synced` marks an account not read yet. Dropping the live paths also halved the bundle (2.5 MB to 1.0 MB).

**Everything worth adding needed state.** v1's README said an agent groups payees better than a fixed category list. In practice the agent re-guessed every merchant on every question, inconsistently. Categories that are decided once per payee, corrected by the owner and kept; notes on a transaction; "these two payee names are one merchant"; alerts when a sync fails or a consent is about to expire; a phone app that keeps the history locally: each of these is a stored decision about stored data. None fits a stateless proxy.

## What else changed, and why

- **KV to D1.** KV can serve an outdated value for up to a minute elsewhere, which could make a sync miss a just-connected bank or reuse a TrueLayer refresh token that had already been replaced (TrueLayer rotates them). D1 never serves an outdated record, so bank connections moved there with the history and KV is gone.
- **Sync as a Workflow.** Reading every account at every bank, retrying and backfilling outlasts a single request. A Workflow runs it in steps on its own schedule, in the EU jurisdiction, with step results sealed so the instance holds no bank data in the clear.
- **Setup from any client.** v1 connected banks only at `/setup` in a browser. v2 has `finance_get_status` and `finance_setup`, which hand back one-time links for the two steps that need the owner in a browser (logging in at the bank, Sync now). A bank authorization's state lives in D1 instead of a cookie, so any browser that opens the link can finish it.
- **One operation, two interfaces.** Each tool is defined once and served both as an MCP tool and as a route of the JSON API under `/api/v1`, which the iOS app uses. A test keeps the two answering the same.
- **Providers out of the tools.** Agents no longer pick Enable Banking or TrueLayer or read their error codes: the Worker chooses the provider by country and reports problems as a small set of kinds (`consent_ended`, `bank_limit_reached`, `temporary`…), each with one remedy.
- **Not strictly read-only.** v1's tools only read. v2's tools can also set a payee's category, merge two payee names, write a note on a transaction, and, when the owner asks, connect, renew or remove a bank. Nothing can move money; there is still no payment path of any kind.

## What it costs, and how v2 contains it

| Cost | How it is contained |
| --- | --- |
| Your bank history is stored on Cloudflare | Every row is sealed whole with AES-256-GCM, bound to its row; only dates, statuses, timestamps and HMAC row keys are readable ([SECURITY.md](../SECURITY.md) lists what else is kept in the clear), and row keys are HMACs, so account IDs and bank references never appear. The key lives in Secrets Store, where nobody can read it back. D1 is in the EU jurisdiction. |
| Losing the key loses the history | That is the point of an unreadable key. D1 Time Travel restores the database to any point in the last 30 days, but not without the key. |
| A store that breaks could serve wrong data | It fails closed: if the key is missing, wrong or the database is unreachable, every data tool refuses with the reason, and bank data is never served live in its place. |
| Answers are up to six hours old | Every answer carries `dataAsOf`. Sync now (from `/setup`, a `finance_setup` link, the app, or the API) reads the banks on demand. |
| Categories send payee context to Workers AI | Payee names, descriptions and typical amounts, never account IDs or balances, go through your own AI Gateway (a zero data retention model; the gateway's logs keep each question, and whether they stay in the EU is not documented); unknown card merchants' names alone may be web searched once. Remove the `AI` binding from `cloudflare.config.ts` and the Worker runs without categories: payees stay uncategorised. |
| More to set up | A D1 database, a Secrets Store secret, an AI Gateway and an Email Sending address, all in your own Cloudflare account. The README walks through each. |

If storing an encrypted copy of your history is not acceptable for you, v1 remains available as the `v1` tag (commit `767686a`): it is simpler to deploy and stores nothing, with the limits above.
