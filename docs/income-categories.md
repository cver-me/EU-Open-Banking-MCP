# Income categories and money back

Status: deployed 9 December 2026. Income category version 1. It extends [payee-categories.md](payee-categories.md), which describes the spending side this reuses. Code: [`src/analysis/categories.ts`](../worker/src/analysis/categories.ts) (lists, `governingDecision`, `applyKindDecisions`, `payeesOf`, `payeeContexts`), [`src/store/categorise.ts`](../worker/src/store/categorise.ts) (`decideIncome`), [`src/store/decision-model.ts`](../worker/src/store/decision-model.ts) (`INCOME_QUESTION`), [`src/operations/categories.ts`](../worker/src/operations/categories.ts) (tools).

Deploy the Worker (with migration `0009`) before the app build that has income categories. That build reads both lists from `GET /payees/lists` and sends `direction` with every category change; the old Worker has neither, so against it the app shows no payee categories until the Worker is deployed.

## Why

Two things were wrong with money coming in before income categories:

1. **Money back counts as income.** Revolut's monthly plan cashback (about a euro a month) is kind `income`, so Home counts it as money that came in, Recurring lists it under Income, and net counts it as earnings. Cashback is money back on spending, which is what the `refund` kind means. But a credit becomes a refund only by bank wording (`REFUND_WORDING`: "refund", "storno", "rimborso"…) or by matching an earlier payment to the same payee (`findRefunds`). Cashback, referral bonuses and friends paying back their share of a dinner match neither.
2. **Income has no categories.** Every `income` transaction gets the category `income` from its kind (`categoryFor`), and only payees with spending were ever asked about (then `spendingByPayee`). So Spending's Income view, grouped by category, is one slice, and "where did my money come from" can only be answered payee by payee.

The two are one design because the Worker already has the pattern: the `transfers` category is a payee decision that changes kind. Money back works the same way: both are entries of one table, `KIND_EFFECTS`, read by `applyKindDecisions`.

## Kinds stay as they are

No new kind. `refund` already means "money given back, not income, set against spending": cash flow keeps it out of `income` and adds it to `net`, Spending shows it per group as `refunded`, and Recurring leaves it out of streams. A separate "reward" kind would have to be handled in cash flow, breakdown, recurring, review, every tool schema and the app, to say what `refund` already says.

## Income categories

A second category per payee, for the money it sends. A payee has at most two: a spending category (as today) and an income category. Most payees have one side only; a friend you pay and who pays you back has both (`people` out, `money_back` in), which is why one category per payee isn't enough.

| Category | For the model | Effect |
| --- | --- | --- |
| `work` | Salary, wages, and invoices paid by clients | label |
| `family` | Money from relatives | label |
| `people` | Money from friends and other private people that is not paying back a share | label |
| `interest` | Interest, dividends and investment returns | label |
| `sales` | Selling things: marketplaces such as Vinted or eBay, private buyers | label |
| `government` | Tax refunds, benefits, grants and other public bodies | label |
| `money_back` | Cashback, rewards, referral and sign-up bonuses, and people paying back their share of something paid for them | **its income becomes `refund`** |
| `transfers` | Money from another account of the account holder | **its income becomes `internal_transfer`** (as for spending today) |
| `other_income` | Income that fits none of the above | label |

- **Undecided income** is `uncategorised`, as undecided spending is. Before this, every income transaction had the category `income`; that value is gone (the app decodes it, as any value it doesn't know, as `uncategorised`).
- **Labels** change grouping only: totals stay the same.
- **`money_back`** runs in `applyKindDecisions`, before `findRefunds`: the payee's `income` becomes `refund`, with a `kindReason` saying who decided ("you put this payee's income in money back" / "the category model put this payee's income in money back"). Which of a payee's two categories governs a transaction is decided in one place, `governingDecision`, for its kind, its label and transfer pairing alike: the spending one for money out, the income one for money in (see "One list per direction" below). Its refunds then count like any other: out of income, in net. Being a refund, it is also out of Recurring and out of the review's income checks.
- **`transfers`** on the income side catches own money the rules miss, such as an own account at a bank that isn't connected. Before, a payee was asked about only if it had spending, so an income-only own account was never caught.
- A refund made by `money_back` has no shop. Its category is its payee's spending category when it has one, else the new category `money_back` (in `categorySchema`, not offered as a spending choice). Spending shows it under that group's `refunded` only when the group also has spending in the range: a breakdown lists groups by their spending, so cashback from a payee never paid shows in cash flow's `refunds`, not in Spending.
- The owner's category stops transfer pairing for the money it governs (`saysNotOwnMoney`, used by `linkTransfers`): the income one for money in, the spending one for money out. Money the bank calls cashback is never paired either.
- The owner's income category, other than `money_back`, also keeps the payee's money in as income when the payee was paid as much shortly before (`findRefunds`): a partner or a parent who is also paid sends income, not refunds. Refund wording still makes a refund.

## One list per direction

Decided 9 December 2026, after review. A payee's spending category decides its money out and its income category its money in, for kind, label and pairing alike, with two exceptions:

1. **The owner's `transfers` covers both directions** unless the owner set the other list too: it says the payee is one of their own accounts, which is true whichever way the money goes. Marking an unconnected savings account `transfers` then takes the money coming back out of income at once, without waiting for the model.
2. **A refund counts under the shop's spending category**, as it undoes spending (Spending shows it as the group's `refunded`); only money back from a payee with no spending category takes its income `money_back`.

The model's answers never cross lists. Before, a spending `transfers` covered money in until the owner set an income category, and the owner's spending category stopped pairing for money in. That let a model's spending `transfers` (0.5) overrule a model's income `family` (0.9), taking a relative's money out of income, and let the owner's spending `people` stop pairing a credit that the model's income `transfers` still turned into a transfer. Now money in from a payee the model put in spending `transfers` is income until its income category is decided; the categorise step reads the history again after saving spending answers, so that question is asked in the same run.

**Listing and asking follow the same rule** (one helper, `otherListGoverns`, in `governingDecision`, `payeesDue` and `describePayee`). While the owner's `transfers` in one list decides the other list's money, the model is not asked the other list's question, since no answer there could apply, and the other list shows the payee as its transactions are labelled: `transfers`, by the owner, with `fromList` naming the list it was set in. Setting the other list's own category takes that direction back. In general a payee reads in a list as every transaction that list holds is labelled; when they differ (only some of the money says cashback), the list's own decision.

If the history can't be read again before the income questions, they wait for the next run: answers from the first read could be wrong, and would be kept until the payee's transactions double.

## The model

- **Who is asked:** payees with `income` by the rules (`ruleKind`) that is still income after refunds are found, or that their own income category or cashback wording moved to refunds or transfers (`payeesOf("in")`), with no income decision, an older `INCOME_CATEGORY_VERSION`, or a decision based on less than half the transactions there are now, and not decided by the owner (in this list, or by `transfers` in the spending one). Busiest first, after the spending payees, under the same `MAX_CALLS_PER_RUN`. The run's log line has `income` counts (payees, due, decided, uncertain, moneyBack, transfers, failed, skipped) and `incomeVersion`.
- **What it sees:** the same `state` as spending (`payeeContexts`), with `direction: "in"`, and the account holders' names, which matter more here (family shares a surname).
- **Question:** one Clef `choice` over the income categories. Instructions: say that cashback, rewards and bonuses from a bank or app are `money_back`, a private person sending their share of something the holder paid for is `money_back`, money from the account holders' own names is `transfers`, and someone with the holder's surname is likely `family`.
- **Thresholds:** labels apply from 0.35 (`CONFIDENCE_THRESHOLD`). `money_back` and `transfers` change totals, so they apply from 0.5 (`KIND_CHANGE_THRESHOLD`).
- **Web search:** no. Income payees are mostly people, banks and employers, not card merchants.
- **Default wording:** "cashback" and "cash back" (`MONEY_BACK_WORDING`) give money in the income category `money_back` with source `kind` while its payee has no income category that applies (none yet, or the model too unsure), so obvious cases are refunds from the first sync. It goes through the same resolver as the decisions, not `REFUND_WORDING`: such payees are listed among income payees (as `money_back` with source `kind` when all their money in says cashback, counted in `totals.byWording`, so the list and search agree), the model is asked about them, and the model's confident answer or the owner's choice replaces it. Cashback by wording is never paired as a transfer. Referral wording varies by bank: left to the decision. (Changed 9 Dec 2026: cashback was in `REFUND_WORDING`, which no category could undo.)
- **Gateway logs:** income questions carry `question: "income_category"` and `version: INCOME_CATEGORY_VERSION` in their metadata; spending questions are logged as before. The owner's correction is sent as feedback the same way.

## Storage

Migration `0009_payee_income_categories.sql`: `payee_income_categories (payee_hash, sealed, decided_at)`, the same shape as `payee_categories`, with `category` from the income list and its own `INCOME_CATEGORY_VERSION`. A separate table, not a direction column, so no stored spending decision changes or is asked again, and the two versions move apart. The owner always wins, as for spending.

## Tools and API

The API mirrors the tools (`worker/src/api/index.ts`), so each change below reaches the app with no new route.

- `finance_set_payee_category`: a new optional `direction: "out" | "in"`, default `"out"`. With `"in"`, `category` is an income category. Calls without `direction` behave as today.
- `finance_list_payee_categories`: a new optional `direction`, default `"out"`. With `"in"` it lists payees that sent money, with their income category, who decided it, the model's choice, confidence and alternatives.
- Listed and searched transactions carry `payeeIncomeCategory` beside `payeeCategory`, when one is decided, and `categoryList` (`out` or `in`): which of the two decides the transaction's `category` (`governingDecision`: the list of the money's direction, unless the owner's `transfers` in the other one applies; a refund always the shop's spending list unless only an income `money_back` applies). Pass it as `direction` to change that category; the app does, instead of working out the precedence itself.
- `finance_get_spending_breakdown` with `direction: "in"` and `groupBy: "category"` groups by income category.
- `finance_search_transactions` takes `categoryList` (`out` or `in`) beside `category`: `people`, `transfers` and `uncategorised` are in both lists, so a breakdown's category key lists exactly its group only with the breakdown's `direction` passed as `categoryList`. The app's Spending passes it, and its own search from the snapshot filters the same way (`TransactionQuery.search`, checked by `ios/Checks/history-parity.sh`).
- `finance_get_cash_flow` doesn't change shape. Money back moves from `income` to `refunds`.
- Server instructions say payees have spending and income categories. They were 2 characters under their 2,048 cap, so "money back is a refund" is said in cash flow's `income` and `refunds` descriptions and in `finance_set_payee_category`'s, not there.

## App

- `Category` gains the income cases. An unknown value already decodes as `uncategorised`, so an older build keeps working.
- Payee Categories has a Spending / Income switch on top; the All / Undecided / By Model filter moved into the filter menu. The category sheet offers the list the transaction's `categoryList` names, so a shop's refund keeps the shop's category and money from a payee the owner marked as one of their own accounts edits that `transfers`.
- Spending's Income view, grouped by category, gets real slices.
- Home's "came in" line no longer counts cashback.

## What changes for existing data

- Past months change: every cashback and every repayment decided as money back moves from income to refunds, so past income goes down and past net stays nearly the same (refunds count in net, as income did).
- Recurring loses the plan cashback from Income: it's a refund now.
- MCP answers change the same way: Claude stops calling cashback income.
- Intesa cuts incoming transfer descriptions at about 140 characters, so a long reason ("REGALO", "RIMBORSO SPESE …") leaves no sender after "disposto da: MITT.:". Such a transfer's payee used to be the whole description, bank codes included. It is now the reason alone (`SENDER_CUT_OFF_WORDING` in `wording.ts`), which still names no one for pairing transfers. They were not put under one payee: the senders differ, so one category for all would be wrong for some, and the reason is all the model can judge by.

## Measuring

The model part had not been measured on real data before deploying. The first sync after deploying asked Clef about every income payee of the last 12 months, the window then read, on the next sync, and a confident `money_back` or `transfers` answer moves that income out of the totals at once. To measure first: label the income payees by hand with `finance_set_payee_category` and `direction: "in"` (the owner's answers are never asked about), or deploy and review `finance_list_payee_categories` with `direction: "in"` and `filter: "model"` after the first sync, correcting what is wrong. Either way, check against the owner's labels that no wage, family or sale payee reaches `money_back` at 0.5, as for spending (see "Decisions and measurements" in payee-categories.md): money back changes totals, so a wrong answer there costs more than a wrong label.

### Against the owner's labels (9 December 2026)

The owner of one deployment labelled a few dozen income payees, and Clef was asked the deployed `INCOME_QUESTION` about them, each state built as `payeeContexts` builds it. Most of the labels were `family`: transfers whose "payee" is the transfer's reason, because the sending bank cut the description before the sender's name. The rest were a few `people`, `transfers` from the owner's own savings, one `money_back` and one `work`.

What Clef answered:

- **Top choice matched under a third:** all the `people`, most `transfers`, few `family` (which went to `people`, `money_back`, `transfers` and others instead).
- **Confidence was low throughout:** median about 0.2, highest about 0.44.
- **Only one answer would have applied, and it was wrong** (`interest` for a savings transfer). No answer reached 0.5 for `money_back` or `transfers`, so no family money would have left the totals.

**Reading:** the two thresholds do their job. `CONFIDENCE_THRESHOLD` (0.35) let the one 0.44 `interest` answer through, and `KIND_CHANGE_THRESHOLD` (0.5) kept every kind-changing answer out. An unsure model leaves these payees uncategorised rather than wrong. But no model can tie a transfer named only by its reason to a parent without the owner: for such senders the owner's labels carry income categories, and the model is a safe default for new ones. What is missing is information the bank never sends, not a better question.

## Open questions

1. Should a friend's repayment be matched to the payment it pays back (the restaurant), so the refund counts under `eating_out` rather than `money_back`? It would be more accurate, but the amounts rarely match (a share, rounded), and a wrong match names the wrong place. Not in this design.
2. Should `government` tax refunds be `money_back` instead? They give back tax paid, but often years later and not as spending this period. Kept as income here.
