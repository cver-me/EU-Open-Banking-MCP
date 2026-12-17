---
name: bank-connections
description: Connect, renew, sync or remove the owner's bank connections, and find out why bank data is stale, missing or not syncing. Use when the owner asks to add a bank, reconnect one, refresh their data, get older history or remove a connection, and when an answer shows an expired connection, accountErrors, incomplete data or a failed sync.
---

# Bank connections

The owner's bank data comes from their EU and UK banks, through services the Worker picks itself: no tool asks which. A sync copies it into a stored history about every six hours, and every finance tool answers from that copy. Each bank connection is a consent the owner gave at their bank, which lasts a limited time (often 90 or 180 days).

## Steps only the owner can do

Logging in at a bank and Sync now need the owner in a browser, so finance_setup's connect, renew and sync actions return a one-time link instead of acting. A client that shows URL elicitations gets sync without the link in the result: it shows the owner the link itself, and the result comes when the sync ends.

- Show the link to the owner as it is, and say in one sentence what opening it does.
- A link works once, for 30 minutes. Making another does not cancel it, so when one is used up or expired, make a new one. When the owner says an old link is gone and you do not know what it was for, ask: connecting a bank, renewing one, or syncing.
- Make the link when the owner is ready to open it: the bank's app may ask them to approve on their phone.
- You cannot open it for them. Wait until they say they are done, then check (see each section).

## Connect a new bank

1. UK bank: finance_setup with action connect and country GB. The owner picks the bank on the page the link opens.
2. Any other bank: finance_setup with action connect, country (ISO code), bank (the owner's name for it, or part of it) and psuType. psuType is personal unless the owner mentions a company, business or freelance account; ask when that is unclear. When the name fits more than one bank, the result is choose_bank with the names that fit: ask the owner which, then call again with that exact name. None fit: try a shorter part of the name.
3. Tell the owner: open the link, log in at the bank, then press Sync now on the page they come back to. Until a sync runs, the bank's accounts do not show. Some banks share history older than 90 days only shortly after the login, so they should press it straight away.
4. Check: finance_get_status shows the bank among connections as active, with its accounts, and the new accounts are not in staleAccounts. If the owner skipped Sync now, finance_setup with action sync and full true does the same.

## Renew a connection

- Offer to renew a connection that is expired or needs_reconnect: its accounts get no new data until it is renewed. Say so and ask; make the link once the owner says yes (or straight away when they asked to renew). needs_reconnect means the bank ended the consent early (a password change or security reset, for example).
- An expiring_soon connection still works. Mention when it ends only if that matters to the answer, and renew it only when the owner asks. Waiting until it expires loses no history: the full sync after renewing fills gaps shorter than about 90 days.
- Steps: finance_get_status for the connectionId (each connection lists its accounts, so match the owner's words, such as "the joint account", to one), then finance_setup with action renew and connectionId. The bank's details come from the old connection, which is removed once the new one works, if the owner logged in to the same bank (for a UK bank they pick it again, so remind them to choose the same one). Renewing early starts a new consent period and loses nothing.
- Tell the owner the same as for a new bank: log in, then press Sync now. Check the same way.

## Fresh data

- finance_setup with action sync reads the last two weeks from every bank. Use it when the owner wants a payment that happened since the last sync.
- Banks allow about four unattended reads a day; the scheduled syncs use them. Sync now from the owner's browser does not count against them.
- After it finishes, every answer's dataAsOf moves forward. A payment the bank does not list yet, not even as pending, still does not show; say so rather than syncing again.

## Missing history

- Signs: an answer with complete false and history_unavailable, whose lateAccounts start later than the owner expects; finance_get_status coveredFrom.
- When a bank was connected recently and its full sync was skipped or failed: finance_setup with action sync and full true reads again all the history each bank shares (UK banks: up to two years).
- When a full sync has already run, the bank shares no more. Some banks share older history only right after a login: renewing the connection and pressing Sync now straight away may get more. Offer that only as a possibility.

## Stale data or failing syncs

finance_get_status answers all of it:

1. Is the stored history available, are the Worker's own credentials valid (providerConfiguration), which accounts are in staleAccounts (not read for over 24 hours), and which problems did the last sync have? An empty staleAccounts means every account is up to date: some banks allow fewer reads a day, so accounts are read at different times, and that is normal.
2. Which connections are expired or needs_reconnect (renew those)? Banks in connectionErrors could not be read right now.

What the problems mean:

| Problem | Meaning | What to do |
|---|---|---|
| consent_ended | A bank consent ended or was refused | Find it in finance_get_status connections and renew it |
| worker_credentials_wrong | The Worker's own credentials for reading banks are wrong or missing | A bank login does not fix it. The owner fixes the Worker's secrets in Cloudflare |
| bank_limit_reached | A bank's daily limit was reached | The next scheduled sync retries; Sync now from the browser also works |
| temporary | Usually passing | The next scheduled sync retries |
| no_bank_connected | No bank is connected | Connect one, if the owner wants to |
| too_many_accounts | More accounts than this personal deployment reads | Remove connections the owner no longer needs |
| other | Anything else | The /setup page and the Worker logs say more |

- accountErrors in an answer lists accounts not synced yet: usually a bank connected moments ago whose sync has not run.

## Remove a connection

- finance_setup with action remove and connectionId; only when the owner asks. It cannot be undone: at the next sync the bank's accounts leave the account list and their stored history is deleted. Connecting the bank again needs a new login and gets back only what the bank shares (often 90 days). If the owner wants to keep using the bank, renew the connection instead: that keeps the history.
- When more than one connection could match, compare institution, state and each connection's accounts (product, currency, type), and ask the owner which before removing. A connection whose accounts list is empty after a sync gives nothing the other connection to that bank does not: likely a leftover from an earlier reconnect.

## What no tool does

Changing the Worker's secrets or alert email: the owner does that in Cloudflare. finance_get_status setupPage is the owner's web page for the same setup steps finance_setup offers, for when they prefer a page.
