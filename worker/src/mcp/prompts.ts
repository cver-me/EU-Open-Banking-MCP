// One-click starters for the questions asked most often. Each fills in exact dates (today
// is UTC) and says which tools to call, so the model needs no date arithmetic of its own.
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { addDays, earlierDate, todayIsoDate } from "../lib/dates";
import { shiftMonths } from "../analysis/periods";

const FRESHNESS = "Say how fresh the data is (dataAsOf). When complete is false, say which figures are a lower bound: with history_unavailable, those of the lateAccounts, before their storedFrom; with not_synced, those of the accounts in accountErrors.";

function prompt(text: string) {
  return { messages: [{ role: "user" as const, content: { type: "text" as const, text } }] };
}

export function registerPrompts(server: McpServer): void {
  server.registerPrompt(
    "monthly_review",
    {
      title: "Monthly review",
      description: "Money in and out for a month against the month before, where it went, and anything worth a second look",
      argsSchema: z.object({
        month: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/).optional().describe("Month as YYYY-MM; omit for last month"),
      }),
    },
    ({ month }) => {
      const today = todayIsoDate();
      const dateFrom = `${month ?? shiftMonths(today, -1).slice(0, 7)}-01`;
      const dateTo = earlierDate(addDays(shiftMonths(dateFrom, 1), -1), today);
      return prompt(`Review my finances for ${dateFrom.slice(0, 7)} (${dateFrom} to ${dateTo}).
1. finance_get_cash_flow with dateFrom ${dateFrom}, dateTo ${dateTo}, groupBy none, compareTo previous_period.
2. finance_get_spending_breakdown with the same dates and compareTo previous_period.
3. finance_review_activity with the same dates.
Then summarize per currency: money in, money out and net against the month before; the five biggest payees and what changed; and the findings worth checking. ${FRESHNESS}`);
    },
  );

  server.registerPrompt(
    "upcoming_payments",
    {
      title: "What's coming up",
      description: "Recurring payments and income expected before a date, against the balances available now",
      argsSchema: z.object({
        until: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe("Date as YYYY-MM-DD, at most 92 days ahead; omit for 30 days from today"),
      }),
    },
    ({ until }) => {
      const today = todayIsoDate();
      const end = until ?? addDays(today, 30);
      return prompt(`What is expected to leave or arrive between ${today} and ${end}?
1. finance_list_recurring with upcomingUntil ${end}.
2. finance_get_balances for every account.
List the expected payments and income by date, then per account and currency compare what is due with the available balance. Never add amounts in different currencies. ${FRESHNESS}`);
    },
  );

  server.registerPrompt(
    "anything_odd",
    {
      title: "Anything odd lately?",
      description: "Possible duplicate charges, fees, price rises, missed income and unusual payments in the last days",
      argsSchema: z.object({
        days: z.string().regex(/^([1-9]|[12]\d|3[01])$/).optional().describe("How many days back, 1 to 31; omit for 7"),
      }),
    },
    ({ days }) => {
      const today = todayIsoDate();
      const dateFrom = addDays(today, -(Number(days ?? "7") - 1));
      return prompt(`Is there anything odd in my accounts from ${dateFrom} to ${today}?
Call finance_review_activity with dateFrom ${dateFrom}, dateTo ${today} and baselineMonths 3. Go through the findings from most to least worth checking, with the transactions behind each, and say plainly when there is nothing to look at. Findings are prompts to check, not conclusions. ${FRESHNESS}`);
    },
  );
}
