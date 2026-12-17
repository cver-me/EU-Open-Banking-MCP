# Provider parity: Enable Banking and TrueLayer

Every MCP tool returns the same kind of information for a UK account (TrueLayer) as for an EU account (Enable Banking), or the difference is stated here.

Sources: Enable Banking schemas in `src/providers/enable-banking/schemas.ts`, the TrueLayer Data API v1 reference, and live UK and EU connections. Live checks looked only at field names, types, and enum values, never amounts, names, or IDs.

Status key: ✅ equivalent · 🟡 filled, but differently or partly · ❌ not available from the provider · ➖ intentionally not mapped

## Accounts (`finance_list_accounts`)

| MCP field | Enable Banking source | TrueLayer source | Status | Notes |
| --- | --- | --- | --- | --- |
| `accountId` | session account UID (bare UUID) | `tl-a-` (accounts) / `tl-c-` (cards) + `account_id` | ✅ | Opaque either way; the prefix routes IDs to their provider |
| `institution` | ASPSP name | provider name from `/me` | ✅ | |
| `country` | ASPSP country | `GB` | 🟡 | Only UK providers (`uk-ob-all`, `uk-oauth-all`) are requested |
| `currency` | account details | account or card `currency` | ✅ | The account's own currency; a bank's country does not imply it |
| `name` (holder) | account details | — | ➖ | Would need TrueLayer's `info` scope; not requested |
| `product` | account details | `display_name` (cards: network and type) | ✅ | |
| `description` | account details | — | ❌ | |
| `usage` | `PRIV` / `ORGA` | `BUSINESS_*` account types → `professional` | ✅ | |
| `cashAccountType` | `cash_account_type` | `TRANSACTION` → `current`, `SAVINGS` → `savings`, cards → `card` | ✅ | |
| Duplicate removal | primary identification hash plus currency | IBAN, or sort code and number (cards: network, last digits, expiry), plus currency | ✅ | In memory only; currency accounts sharing one IBAN stay separate |

## Balances (`finance_get_balances`)

| MCP field | Enable Banking source | TrueLayer source | Status | Notes |
| --- | --- | --- | --- | --- |
| `amount` | decimal string | JSON number → exact decimal string | ✅ | Both formatted to the currency's minor-unit digits |
| `balanceType` | ISO 20022 code | `current` → `interim_booked`, `available` → `interim_available`, overdraft and credit limit → `informational`, last statement → `closing_booked` | 🟡 | TrueLayer flattens each bank's balances into a few fields; the mapping is an interpretation |
| `label` | bank's balance name | fixed descriptive labels | 🟡 | e.g. "current balance (booked)", "available balance (includes any arranged overdraft)" |
| `referenceDate` | bank reference date | card last-statement date only | 🟡 | |
| `lastChangedAt` | bank last-change time | — | ➖ | TrueLayer's `update_timestamp` is its own fetch time, not a bank change time |

## Transactions (list, search and analysis tools)

| MCP field | Enable Banking source | TrueLayer source | Status | Notes |
| --- | --- | --- | --- | --- |
| `amount` / `direction` | amount + `CRDT` / `DBIT` | absolute amount + `transaction_type` | ✅ | Card amounts are unsigned, so the type decides direction |
| `status` | seven statuses | `booked` (settled) and `pending` | 🟡 | `held`, `cancelled`, `rejected`, `scheduled` do not exist in TrueLayer v1 |
| `transactionDate` | bank transaction date | pending `timestamp`, as a Europe/London date | 🟡 | Timestamps are UTC instants |
| `bookingDate` | booking date | settled `timestamp`, as a Europe/London date | 🟡 | A posting date, used as a stand-in for the purchase date |
| `valueDate` | value date | — | ❌ | |
| `counterparty` | creditor or debtor name | `merchant_name`, then `meta.provider_merchant_name`, `meta.counter_party_preferred_name`, and (credits only) `meta.debtor_account_name` | ✅ | Banks fill different fields; some send the merchant only in `meta` |
| `description` | remittance information + note | `description` + `meta.user_comments` | ✅ | |
| `merchantCategoryCode` | MCC | — | ❌ | |
| `reference` | entry reference | normalised provider transaction ID, else provider transaction ID | ✅ | TrueLayer documents its normalised ID as stable between requests. Enable Banking passes on the bank's ID, or makes one from the booking date and position in the day, which changes when the bank corrects a booked transaction. Either way, each complete read replaces the stored booked rows it covers within the 90 shared days (from the later of its oldest booked payment and the day after its first), so a changed reference never leaves a duplicate |
| `paymentReference` | creditor reference | `meta.provider_reference` | 🟡 | Bank-dependent |
| `bankTransactionDescription` | bank transaction code | bank's `meta.provider_category`, else TrueLayer's `transaction_category` | ✅ | e.g. "faster payments in", "direct debit" |
| Pagination | provider continuation key | 90-day windows, newest first | ✅ | A 366-day scan takes five pages per account. The first window of a read up to today stays within the 90 days a bank shares without a fresh login, so a refusal there fails the read instead of answering with nothing |
| Pending | in the main list | separate endpoint, read on the first page over its 90 days | ✅ | |

## Connection lifecycle

| Area | Enable Banking | TrueLayer | Status | Notes |
| --- | --- | --- | --- | --- |
| Consent length | bank maximum | 90 days | 🟡 | `/setup` warns 14 days ahead; **Reconnect** replaces the old connection when the same bank is reconnected. TrueLayer's `/connections/extend` needs a reviewed consent screen and the owner's contact details, so it is not used |
| Expired consent | session skipped | connection skipped and marked EXPIRED on `/setup` | ✅ | |
| Removal | closes the session | revokes the credential (`DELETE /api/delete`) | ✅ | |
| Account IDs after renewal | new IDs | kept, except for some banks | ✅ | Clients should rediscover with `finance_list_accounts`. Stored history is keyed by an ID that survives renewal: for Enable Banking the bank's identification hash plus currency; for TrueLayer the `account_id` itself. TrueLayer derives `account_id` from the account fields the bank returns, so it changes only when those do: always possible for Bank of Ireland, Sparkasse, Monzo and TSB, or for any bank when an account changes (for example an upgraded current account). Starling is not among them ([TrueLayer support](https://support.truelayer.com/hc/en-us/articles/360014473857), checked 4 December 2026). If one of those banks is added, match a changed ID back to its stored history by IBAN, or sort code and account number, as TrueLayer advises |
| History older than 90 days | bank-dependent; `transactions_extended_history: true` asks the owner for any extra consent a bank needs for it | `sca_exceeded` stops the sync's paging for that account; the tools report the earlier days as `history_unavailable` | 🟡 | TrueLayer has no such option: banks share it only in the 5 minutes after login. Some banks return empty results instead, which cannot be told apart from no activity |
| First read of an account | one read with the `longest` strategy (Enable Banking finds the earliest day); the step-down below if it fails | 730 days in 90-day windows, newest first, until the bank refuses (`sca_exceeded`) or the range ends | ✅ | Both reach as far back as the bank shares; the coverage starts at the oldest transaction returned, never later than 89 days back. The step-down (730, 548, … 89 days) is for refusals of a whole period (`WRONG_TRANSACTIONS_PERIOD`), which TrueLayer does not give |
| Token refresh | — (stateless JWT) | refreshed by the sync and by `/setup` when expired; any rotated refresh token is stored | 🟡 | One sync runs at a time (`sync_lock`), but a `/setup` request during a sync is not serialized with it |
| Provider failure | — | each provider syncs in its own step, so one failing leaves the other's accounts updated | ✅ | The failing provider's accounts keep their last stored data, with an older `dataAsOf`; an account never synced is listed in `accountErrors`, and the analysis tools add `not_synced` |

## Not available from TrueLayer

Left empty rather than invented: account holder `name` and `description`, balance `lastChangedAt`, transaction `valueDate` and `merchantCategoryCode`, and the `held`, `cancelled`, `rejected`, `scheduled`, and `other` statuses.
