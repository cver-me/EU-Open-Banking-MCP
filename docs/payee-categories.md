# Spending categories per payee

Income categories, for the money a payee sends, and money back (cashback, rewards, a share paid back) counting as refunds: [income-categories.md](income-categories.md). They reuse everything here.

Status: built and running since 4 December 2026. Category version 3, decided by Clef through the `finance` AI Gateway (Clef 2 since 11 December 2026; answers from before were given by Clef and are kept). Code: [`src/analysis/categories.ts`](../worker/src/analysis/categories.ts) (list, thresholds, context), [`src/store/categorise.ts`](../worker/src/store/categorise.ts) (the sync step: whom to ask, when to search, the call budget), [`src/store/decision-model.ts`](../worker/src/store/decision-model.ts) (how Clef is asked, web search and feedback), [`src/operations/categories.ts`](../worker/src/operations/categories.ts) (tools).

## Why

The tools could say who was paid but not what kind of spending it was, so "how much did I spend eating out on my trip" made the agent guess from merchant names every time. No bank supplies categories (measured 4 December 2026 with the transaction field log):

| Signal | Starling (TrueLayer) | Revolut (Enable Banking) | Intesa (Enable Banking) |
| --- | --- | --- | --- |
| Merchant / payee name | yes | yes | only inside the description |
| Payment type | Starling's own + TrueLayer's | `bankTransactionCode` | only inside the description ("PAGAM. TRAMITE POS", "PREL") |
| Original currency abroad | no | some (`originalCurrency`) | no |
| Merchant location | no | no | city at the end of the description |
| Category or MCC | no (`transaction_classification` always empty) | no | no |

So categories are inferred from the payee name and whatever context the banks do send.

## How it works

1. **Payees, not transactions.** One category per `payeeKey` (the normalised payee the analysis already uses). Every past and future transaction with that payee gets it.
2. **Rules first.** The `kind` rules fix the category of everything that isn't spending (next section). Only payees with spending go to the model.
3. **A decision model.** Clef 2 (`@cf/cloudflare/clef-2`, Cloudflare-hosted, zero data retention, $0.24 per million input tokens as Clef was; it replaced Clef, `@cf/cloudflare/clef`, 27B, on 11 December 2026 with the same questions and thresholds) takes a `state` and one `choice` question and returns the chosen category, a probability for every category and a confidence. No prompt-to-JSON parsing.
4. **The owner always wins.** A category set with `finance_set_payee_category` is stored as `source: "you"` and the model never redoes it.
5. **Web search when unsure.** A card payee the model is unsure about is searched once on the web (Linkup, through the Web Search API) and the model asked again with what was found. The model still decides; the search only says what kind of business the name belongs to.

## Same payee under two names

Card terminals cut merchant names short and add a town or street, and banks write one merchant differently: Revolut sends "Go-mobile.it - Ricarica", while Intesa's POS line ends "PRESSO GO-MOBILE.IT - RICARIC MILANO" (the card network's 22-character name, then the town). Each name is its own `payeeKey`, so a top-up moved from one bank to the other looked stopped at one and new at the other, and each name needed its own category. Code: [`src/analysis/same-payee-pairs.ts`](../worker/src/analysis/same-payee-pairs.ts) finds the pairs to ask about; [`src/analysis/same-payees.ts`](../worker/src/analysis/same-payees.ts) reads the decisions (`SamePayees`).

- **Candidates (a rule):** a payee whose name starts with another payee's name, its last word possibly cut short (`ricaric` for `ricarica`, two letters at least, never the first word), with at most three words after. Names are compared with a possessive s joined back on (`Sainsbury's` and `SAINSBURYS S/MKTS`); payee keys stay as they are, so no stored decision changes key. (A card terminal's name in front, such as Zettle, SumUp, Square or CCV, is already dropped from the payee name itself: `Zettle_*Fox And Hound` is `Fox And Hound`.) Two keys for one name so compared pair the longer with the shorter. Each payee is paired with the most specific name it starts with. A payee in no such pair is then paired through merchant names (below): with the payee whose merchant name is the same or one its own starts with, the busiest of several (Clef is surer against the payee it knows most about; a name read whole ranks first, and only a payee that ranks before it counts, so pairs never loop). When the busiest changes, its own old model answer is forgotten. Either way, only pairs where either name was paid by card count, before the best is chosen (a card payment type or POS wording, as for web search): cut names and appended towns come from card terminals, while people are paid by transfer under names that may share a first name. The rule only finds pairs; it decides nothing.
- **Merchant names (Clef):** Intesa prints the card network's merchant record as it is: the name, cut at 22 characters, then the town ("Wise Bruxelles", "EXAMPLE PIZZA TOWNVILLE"), and other banks' card payees carry places too ("Example Bakery Harbourside", "Tollco Citta Sud"). The town cannot be cut off by a rule: "Bar Alta Porta" and "Milan Airports Shop" keep theirs. So the sync step asks Clef, once per card payee of two words or more, where the business name ends: Clef writes no text, so each possible cut of up to three words is an option of a `choice` question, and it can only pick a part of the name the bank wrote. Up to 64 payees go in one call. The merchant name only finds pairs; payee keys stay as the bank wrote them, so categories and owner decisions are untouched. Stored per payee, asked again only under a new `MERCHANT_NAME_VERSION`.
- **Decision (Clef):** the sync step asks Clef once per new pair, before the categories, under the same call cap: one `choice` question, `same` or `different`, with both payees' context (as for categories, without web results or the holder's names), asked in both orders and averaged, because Clef leans on which payee comes first. The instructions say branches of a chain are one merchant and a payment processor's name (PayPal, SumUp) followed by another name is that other business. `confidence` is the probability of `same`; "same" applies from **0.6** (`SAME_PAYEE_THRESHOLD`, see "Decisions and measurements"). Every answer is stored, so a pair is asked once; it is asked again only under a new `SAME_PAYEE_VERSION` (merged pairs included: the step reads payees as their banks named them) or when the payee's candidate is now another payee (by name, or by merchant name when the busiest changes). An answer Clef gives without a probability is not stored, and the pair is asked again. A pair the owner's decisions already make the other way round is never asked (the owner says A is B: the model is not asked whether B is A), and a model answer from before that loops back through the owner's decisions is forgotten. Should decisions ever loop, every payee in the loop counts under the same one: past the owner's decisions, at a payee the model merged, else the smallest key. Chains are followed to their end. The owner's tool refuses a decision that would loop.
- **Applied everywhere:** `analyzeTransactions` counts a payee decided to be another under that one (`SamePayees`, built once per read, following chains), so recurring payments, reviews, breakdowns, search and categories all see one payee. The transaction list shows it too, and search finds it by either key. A payee found to be another this run is not given a category of its own.
- **The owner wins:** `finance_set_same_payee(payeeKey, sameAsKey | null)` merges two payees or keeps one apart, also from the model's later answers. `finance_list_payee_categories` lists the names that count under each payee as `alsoKnownAs`: with their own keys for the app, as names only for a model (a name, normalized, is its key). Transactions and breakdowns show the payee names count under, so a merge is undone by the merged name's own key: keeping apart a payee that is not merged itself but has names counting under it is refused, naming them. A payee can be merged into any payee known by its decisions or in the stored history under any of its names. Only the payee names count under keeps a category: `finance_set_payee_category` given a merged name sets that payee's and returns its key. A category the owner set on a name before it was merged is not lost: while the payee has none of the owner's in that list, the newest the owner set on its merged names applies to it (`mergedDecisions`, applied once where stored reads open the decisions, so every tool, the categorise step and the app see it); the names' model answers are not carried over, and undoing the merge gives the name its own back. Handing the payee back to the model (`category: null`) also removes the owner's categories on its merged names in that list.

## Categories from kind

| Kind | Category |
| --- | --- |
| `internal_transfer` | `transfers`: moves between your own accounts, savings, joint accounts and currency exchanges |
| `income` | the payee's income category ([income-categories.md](income-categories.md)), else `uncategorised` |
| `fee` | `fees` |
| `cash_withdrawal` | `cash` |
| `refund` | the category of the payee it came from, or for a refund naming no shop, of the payment it gives back (a refund from Ryanair is `travel`); money back from a payee with no spending category is `money_back` |

The rules miss some own-account moves: Intesa sends only a first name ("JANE") for transfers to yourself. So `transfers` is also a category the model can pick, and the state carries the holder names the banks report. A confident `transfers` answer turns that payee's spending into `internal_transfer`, with the reason saying so. Money coming back from it is decided by its income category ([income-categories.md](income-categories.md)): the model's answers never cross lists. The owner's `transfers` does: it says the payee is one of their own accounts, so it covers money both ways unless the owner set the other list too.

## Spending categories

`groceries`, `eating_out`, `transport`, `travel`, `shopping`, `home`, `bills`, `subscriptions`, `health`, `leisure`, `personal_care`, `taxes_government`, `gifts_donations`, `people`, `transfers`, `other`.

The text the model sees for each one is `SPENDING_CATEGORIES` in `src/analysis/categories.ts`. Changing that text, the list or the model means bumping `CATEGORY_VERSION`, which makes every model decision be asked again on the next sync.

Version 2 added merchant types the first run missed, with well-known chains as examples (Esselunga, Iper, OVpay, Dr Max, SATAP, motorway exits such as "Milano Sud"). Some of those names came from real misses, so gains on exactly those payees overstate how well it does on new ones. Prefer describing patterns ("motorway operators or exit names") over adding more names.

## What the model sees

One `state` per payee, built from all the stored history, so every payee the app and tools list gets one, with no account IDs or balances. Descriptions can still carry a payee's IBAN (Italian transfer wording does); the gateway logs are the deployer's own, so it is left in:

```json
{
  "payee": "Example Café",
  "descriptions": ["Example Café AMSTERDAM"],
  "bankTypes": [],
  "bankCodes": ["CARD_PAYMENT"],
  "providerTypes": [],
  "direction": "out",
  "transactions": 2,
  "typicalAmounts": ["24.00 EUR"],
  "originalCurrencies": ["GBP"],
  "banks": ["Revolut (IT)"],
  "firstDate": "2026-05-02",
  "lastDate": "2026-05-03",
  "accountHolders": ["the holder names the banks report"]
}
```

- `descriptions`: up to 5 distinct raw descriptions, at most 140 characters each, with long reference numbers removed.
- `bankTypes`, `bankCodes`, `providerTypes`: the bank's own payment type, Revolut's `bankTransactionCode` and TrueLayer's `providerTransactionCategory`, as sent (TrueLayer's codes lower-cased into words).
- `typicalAmounts`: the median amount per currency. `direction` is "in and out" when the payee also paid money back.
- `web`: after a web search (see "Web search"): up to 3 results, each a title (at most 200 characters) and at most 800 characters of description. It is on the second question, and on every later question about that payee, since the results are stored.
- Plus the instructions in `decision-model.ts`, which explain the fields and that card-terminal names are often truncated with a town or motorway exit appended. With `web`, one more sentence says what it is and that it can be about a different business with a similar name.

Known limits:

- Intesa repeats one boilerplate description per payment ("PAGAM. TRAMITE POS … 21/01-09:34 - Carta n.… ABI … COD. …"), so its five "distinct" descriptions are usually one description with five timestamps. Masked card numbers ("1234 XXXX XXXX XX56") are removed; where Intesa runs the number into the next word ("XX56ABI") it stays, already masked. Stripping that boilerplate was tried and made no difference overall (see "Decisions and measurements"), so it stays.
- The newer fields (`bankTransactionCode`, original currency, `providerTransactionCategory`) carry little signal: Starling's is `purchase` on every card payment, Revolut's is mostly `CARD_PAYMENT`, and Intesa sends none. So re-reading old history for them does not help categories. Measured on the review run; see "Decisions and measurements".

## When it runs

The step `categorise payees` runs at the end of every sync, scheduled or Sync now, after the account list is saved:

- **Who is due:** spending payees with no decision, a model decision from an older `CATEGORY_VERSION`, or a model decision based on less than half the transactions there are now. The owner's decisions are never redone, nor asked about while the owner's `transfers` in the income list decides the payee's money out. Busiest payees first.
- **How many:** a run starts no new payee once it has made 150 gateway calls (`MAX_CALLS_PER_RUN`), so it ends a little above that at most; 6 payees at a time. Each answer is saved as it comes, so a failure late in a run loses nothing already paid for. A payee takes one call, or three when it is searched (ask, search, ask again). A larger backlog (a bank just added with its history) is finished in the same sync: while a round leaves payees unasked at the cap, or the gateway rate limited it (429), the Workflow sleeps a minute and runs another round (`categorise payees (round 2)`, …), up to 5 rounds, about 750 calls (`MAX_CATEGORY_ROUNDS` in `src/store/sync-workflow.ts`). The sync slot stays taken until the rounds end, so a Sync now shows as running until then; each round renews it, and none runs once another sync has it. A database hiccup passes like a 429; out of credit (402) or a store that cannot be used ends the rounds, and so does a round with nothing left. What is left after the last round waits for the next sync, and the Worker logs `Categorising rounds ran out` with the count.
- **Failures:** a failed call leaves the payee due: a later round asks it again if one runs, else the next sync. If the gateway refuses a call (402 out of credit, 429 rate or spend limit), the round starts no new calls and the rest stay due for the next round (429, while rounds remain) or sync (402); the gateway's own reason goes in the warning. Each round's step is retried once and times out after 10 minutes; a failure ends the rounds, is logged with its round, and never fails the sync.
- **Banks:** none are read, so it doesn't count against PSD2's four background reads a day.
- **Merchant names, then same payees, first:** new card payees' merchant names, then new same-payee pairs, are asked before any category (see "Same payee under two names"), under the same cap.
- **Logs:** one line per round (`Payee categories`), so up to 5 a sync, with counts: payees, due, decided, uncertain, transfers, keptFirst, failed, skipped, unlogged, searched, searchFailed, `merchantNames` (due, read, failed, skipped) and `samePayees` (due, decided, same, failed, skipped). Every due payee is in exactly one of decided, failed and skipped. No payee names in Workers Logs.

## Confidence

A model answer applies from confidence **0.35**; a `transfers` answer, which takes spending out of the totals, from **0.5**. Below that it shows as `uncategorised` but is kept, with its probabilities, for review. Confidence describes the shape of the probabilities, not whether the answer is right.

## Web search

Some payees are known only by a company name (Example SNC, Example Group, EXAMPLE S.R.L.), and no wording of the question can tell what they sell. A web search can: the Italian business registers that search engines index say "bar", "gelateria" or give the business's activity code.

- **When:** the model's first answer is below the threshold, the payee was paid by card (`searchable`: a card payment type, or Italian POS wording, `CARD_WORDING` in `wording.ts`), and the model did not take it for a person (`people`). Transfers can go to people and people's names are never searched; a card payment goes to a merchant.
- **What:** the payee's name, as shown in the tools, through `env.AI.websearch({ gatewayId, provider: "linkup", limit: 3 })` (`gatewayId` is the deployment's gateway, see AI Gateway). Nothing else about the owner or the payments is sent.
- **Then:** the model is asked again with the results in `state.web`, and that answer is kept, applied or not. The results are stored sealed with it, so a payee is searched once: a later redo (a new `CATEGORY_VERSION`, twice the transactions) reuses them, and an empty result is kept as "searched, nothing found".
- **Failures:** a failed search keeps the first answer and is counted in `searchFailed`; that payee is not searched again unless it is asked about again. A refused search (402, 429) stops the run like a refused model call. If the second question fails, the first answer is kept with the results (counted in `keptFirst`), so they are not paid for twice.
- **Provider:** Linkup keeps no data (zero data retention) and is billed to the gateway's credits, so the Worker holds no search key. Exa and Parallel did about as well on the review set (see "Decisions and measurements"); Exa keeps data, and Parallel is not in the Web Search API (own account and key, no zero data retention below its $1,000-a-month plan).

## Storage

Migration `0004_payee_categories.sql`: `payee_categories (payee_hash, sealed, decided_at)`. The payee is known only by an HMAC of its key, and the decision is AES-GCM sealed whole, like every other row:

The model's answer: `{ payeeKey, category, source: "model", confidence, probabilities, version, basedOnTransactions, decidedAt, logId?, web? }`. The owner's: `{ payeeKey, category, source: "you", decidedAt, web? }`. Rows are checked against the category list when read; one that no longer fits (a renamed category) is logged and left out, so that payee counts as undecided.

Migration `0006_same_payees.sql`: `same_payees (payee_hash, sealed, decided_at)`, the same way. The model's answer: `{ payeeKey, payee, sameAsKey, sameAs, same, source: "model", confidence, version, decidedAt, logId? }`; the owner's: `{ …, source: "you" }` (`sameAsKey` empty when kept apart before any pair was found).

Migration `0007_merchant_names.sql`: `merchant_names (payee_hash, sealed, decided_at)`, the same way: `{ payeeKey, payee, merchant, confidence, version, decidedAt, logId? }`.

`probabilities` keeps only options at 1% or more. `logId` is the AI Gateway log of the model's answer (see below). `web` is what a web search found, kept so it is not searched again. Setting a category keeps any search results. Setting it to `null` deletes the row, results included, and hands the payee back to the model, which may search it again. A save never replaces a later decision (`decided_at`), so a run that started before the owner set a category cannot overwrite it.

## Tools

- Every analysed transaction has `category` and `categorySource` (`model`, `you` or `kind`). Listed and searched transactions carry `payeeCategory` (the category of the payee they count under, and who decided it), absent when undecided, and `bankPayee` (the name and key as the bank gave them) when that name counts as another payee, so a merge can be undone from a transaction.
- `finance_get_spending_breakdown` takes `groupBy: "category"`, and `finance_search_transactions` takes `category` to list a category group's transactions in full.
- `finance_list_payee_categories`: each spending payee with its category, who decided it, the model's choice and confidence, and alternatives at 10% or more. `filter: "undecided"` lists the uncategorised ones; `filter: "model"` lists every model answer, unsure ones included, for review.
- `finance_set_payee_category(payeeKey, category | null)` and `finance_set_same_payee(payeeKey, sameAsKey | null)`: with `finance_set_transaction_note`, which changes no category, the only write tools besides setup, and they touch these decisions only.
- The server instructions say how categories work, that "uncategorised" should be said rather than guessed, and that the owner's corrections win.

## AI Gateway

Every call goes through the deployment's gateway, `finance` here (`aiGatewayId` in `worker/deployment.ts`, read by the Worker as `AI_GATEWAY_ID`): `env.AI.run(model, input, { gateway: { id: gatewayId, metadata }, returnRawResponse: true })`, and each web search through `env.AI.websearch({ gatewayId, … })`.

- **Settings:** authentication on (it cannot be turned off), no cache (every question is different), no gateway retries, full logs capped at 10,000 with the oldest deleted first, Workers AI billed from the gateway's credits (`--workers-ai-billing-mode unified`), and a policy that caps spending at $1 a day (AI Gateway's older spend limits are deprecated in favour of policies). The README has the command that creates it.
- **Access:** the Worker reaches the gateway only through its AI binding, which is pre-authenticated, so the Worker holds no API token. Requests without a valid token are refused (401, checked 4 December 2026). AI Gateway API tokens cannot be scoped to one gateway: any account token with AI Gateway Run can spend the credit, and any with AI Gateway Read can read the logs. Keep those permissions off tokens that do not need them.
- **Logs:** they keep each payee's state and the model's answer. That is deliberate for a single-owner tool: it makes a wrong answer explainable and lets a change be replayed and compared. Whether gateway logs stay in the EU is not documented; accepted for the owner's own data.
- **Metadata on each call:** category `version`, the payee's transaction count, and `web` (whether the question carried search results).
- **Log ids:** each call reads its log id from its own response header (`cf-aig-log-id`). `env.AI.aiGatewayLogId` holds only the latest call, which is wrong when calls run in parallel.
- **Feedback:** when the owner sets a category, the model's earlier answer gets feedback on its log: `+1` if it was right, `-1` if not, with the owner's category in its metadata. Over time that is a labelled set of real inputs.

### Billing

The gateway's Workers AI billing is **unified billing**: calls are paid from prepaid AI Gateway credits (auto top-up off). Two limits come with it:

- **200 calls a minute per gateway** (429, code 2018). Documented; the 150-call cap keeps a run under it.
- **Credit set aside per call** (402, code 2052, "available balance is $0.05"). Not documented. Observed on 4 December 2026: with under $10 of credit, every run of more than about 110 calls was refused after roughly that many successful calls in under 12 seconds, whether the calls were Clef-flash or Clef and whether $0.017 or $0.026 had been spent. So each call appears to set aside about $0.08 until it is settled a few minutes later, while costing about $0.0002. A run 3 minutes later worked again. Reported to Cloudflare. Normal syncs ask about a handful of payees, so only a full redo or a large backfill hits it, and the next sync finishes. Keep a few dollars of credit: below about $2, even small runs would be refused.

## Cost

About 970 input tokens per payee (state plus question); Clef charges no output. That is about $0.00023 per call: well under $0.10 to decide a few hundred payees, then fractions of a cent per sync. A web search costs $0.005 (Linkup's list price) plus a second Clef call; only new, unsure card payees are searched, a handful a month. Credits bought for the gateway carry a 5% fee.

## Decisions and measurements

Measured on one owner's real history (a few hundred payees across three banks), so the numbers below are rounded and the payees are left out.

- **Threshold 0.35:** on review, model answers between 0.35 and 0.5 were all right; most answers below it were merchants the model did not know (motorway toll booths, transit card readers, small shops known only by a company name such as S.R.L. or SNC). A company name alone can't be categorised without outside information, hence the web search.
- **Clef over Clef-flash:** side by side, the two agreed on most payees; Clef was confident on more of them, and where they differed and Clef was confident, Clef was right.
- **Cleaner input, tried and dropped:** replaying every logged question with Intesa's boilerplate, dates and reference codes stripped made no difference overall, so descriptions are sent as they are.
- **Owner review:** the owner went through every payee; about 93% of the model's applied answers were right, the misses mostly close calls (a bakery as `eating_out` or `groceries`). The owner's corrections are stored as `source: "you"` and sent back to the gateway as feedback.
- **Web search:** for card payees the model was unsure about, adding the top three search results let it apply a category to roughly a quarter to a third of them, mostly right. Linkup, Exa and Parallel were within the test's margin; Linkup at 800 characters of description was built because it keeps no data, needs no key and is billed to the gateway's credits.
- **Same payees (0.6):** on pairs the owner labelled, right merges scored well above 0.6 and pairs rightly kept apart (a payment processor followed by another business, two branches of a tour company in different cities) well below. Asking in both orders and averaging was added because swapping which payee comes first moved the probability by up to 0.29. Only pairs with a card payment on either side are asked.
- **Merchant names:** Clef cut the town off nearly every Intesa card line correctly and kept most names without a place whole; about 4% of cuts were wrong, mostly leaving a generic word. A wrong cut only proposes a pair. Against the busiest payee rather than the shortest name, Clef merged branches of one chain far more often, hence the busiest. Payees in a pair by name are not paired by merchant name, which once made a loop.
- **Clef 2** (11 December 2026): every logged question replayed against `@cf/cloudflare/clef-2`. Surer on categories (median confidence 0.57 → 0.75) and about even with Clef against the owner's labels; clearly better on same payees (order matters less, three more right merges at 0.6, none wrong); merchant names better and worse in equal measure. Switched with the same thresholds and no version bump, so nothing already decided moves.

## Open questions

1. Can Workers AI inference be kept in the EU? Not checked. Sending was accepted either way.
2. Should the category text move airport parking and transit to `transport`? The web search replay's wrong answers point there; worth a version bump only with other changes, replayed against the labelled set first.
