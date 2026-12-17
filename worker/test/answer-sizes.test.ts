import { afterEach, describe, expect, it, vi } from "vitest";
import { MAX_INSTRUCTIONS_LENGTH } from "../src/mcp/server";
import { lookbackRange } from "../src/analysis/periods";
import { HISTORY_MONTHS, historyRange, seedSynthetic } from "./support/synthetic";
import { callTool, listTools, onToday, serverInstructions, TODAY, TOOL_LIST_BUDGET, toolSize } from "./support/worker";

// What a model reads from this server, measured against the limits clients put on it, over a
// long-held made-up history (test/support/synthetic.ts, busy). Prints a table of each tool's
// share of the tool list and each read tool's answer at its default and at its largest, and
// fails when an answer is over Claude Code's cut (worker.test.ts checks the tool list and the
// instructions). `bun run sizes` prints the table; plain `bun run test` checks.
/** Claude Code cuts a tool's answer at 25,000 tokens (MAX_MCP_OUTPUT_TOKENS) and warns well before. */
const ANSWER_TOKEN_LIMIT = 25_000;
const ANSWER_TOKEN_WARNING = 10_000;
/**
 * Measured on the live answers with Anthropic's token counter (evals: bun run inspect, 2026-12-16):
 * 1.9 to 2.2 characters a token, every tool. Digits, ids and keys cost far more than prose.
 */
const CHARS_PER_TOKEN = 1.9;

/** Everything stored: ranges and lookbacks reach the whole history, so their largest answers are over it. */
const ALL = historyRange(TODAY);
const MONTH = { dateFrom: "2026-08-01", dateTo: TODAY };

/** Each read tool at its defaults over a month, and at its largest over the whole history. */
const ANSWERS: Array<{ tool: string; label: string; args: Record<string, unknown> }> = [
  { tool: "finance_list_accounts", label: "default", args: {} },
  { tool: "finance_get_balances", label: "default", args: {} },
  { tool: "finance_get_status", label: "default", args: {} },
  { tool: "finance_list_transactions", label: "month, default page", args: MONTH },
  { tool: "finance_list_transactions", label: "all, limit 100", args: { ...ALL, limit: 100 } },
  { tool: "finance_search_transactions", label: "month, category", args: { ...MONTH, category: "groceries" } },
  { tool: "finance_search_transactions", label: "all, text, limit 100", args: { ...ALL, query: "ar", limit: 100 } },
  { tool: "finance_get_cash_flow", label: "month", args: MONTH },
  { tool: "finance_get_cash_flow", label: "year by week, vs last year", args: { ...lookbackRange(TODAY, 12), groupBy: "week", compareTo: "previous_year" } },
  { tool: "finance_get_cash_flow", label: "all by month", args: ALL },
  { tool: "finance_get_spending_breakdown", label: "month", args: MONTH },
  { tool: "finance_get_spending_breakdown", label: "all, 50 groups, transactions, vs previous", args: { ...ALL, limit: 50, includeTransactions: true, compareTo: "previous_period" } },
  { tool: "finance_show_spending", label: "all, by payee, vs previous", args: { ...ALL, groupBy: "payee" } },
  { tool: "finance_list_recurring", label: "default", args: {} },
  { tool: "finance_list_recurring", label: "stopped too, 92 days upcoming", args: { includeStopped: true, upcomingUntil: "2026-11-30" } },
  { tool: "finance_list_recurring", label: "all, stopped too", args: { lookbackMonths: HISTORY_MONTHS + 1, includeStopped: true } },
  { tool: "finance_review_activity", label: "month", args: MONTH },
  { tool: "finance_review_activity", label: "all, 6 months baseline", args: { ...ALL, baselineMonths: 6 } },
  { tool: "finance_list_payee_categories", label: "default", args: {} },
  { tool: "finance_list_payee_categories", label: "all, limit 150", args: { limit: 150 } },
];

afterEach(() => {
  vi.useRealTimers();
});

function table(header: string[], rows: Array<Array<string | number>>): string {
  const cells = [header, ...rows.map((row) => row.map(String))];
  const widths = header.map((_, column) => Math.max(...cells.map((row) => row[column]!.length)));
  const line = (row: string[]) => row.map((cell, column) => (column === 0 ? cell.padEnd(widths[column]!) : cell.padStart(widths[column]!))).join("  ");
  return [line(cells[0]!), widths.map((width) => "-".repeat(width)).join("  "), ...cells.slice(1).map(line)].join("\n");
}

describe("what a model reads", () => {
  it("keeps every answer within what clients pass on", async () => {
    onToday();
    // The Worker logs a line per request and tool call; the table is what this prints.
    const quiet = vi.spyOn(console, "log").mockImplementation(() => undefined);
    await seedSynthetic(TODAY, { busy: true });

    const tools = await listTools();
    const toolRows = tools.map((tool) => ({
      name: tool.name, description: (tool.description ?? "").length, schema: JSON.stringify(tool.inputSchema).length, total: toolSize(tool),
    }));
    const listTotal = toolRows.reduce((sum, row) => sum + row.total, 0);
    const instructions = (await serverInstructions()).length;

    const answers = [];
    for (const { tool, label, args } of ANSWERS) {
      const result = await callTool(tool, args);
      const text = result.content.map((block) => block.text).join("");
      // The longest list in the answer: transactions, groups, payees or periods.
      const rows = Math.max(0, ...Object.values(result.structuredContent ?? {}).filter(Array.isArray).map((list) => list.length));
      answers.push({ tool, label, error: result.isError === true ? text : undefined, chars: text.length, tokens: Math.ceil(text.length / CHARS_PER_TOKEN), rows });
    }

    quiet.mockRestore();
    console.log([
      "",
      `Tool list: ${listTotal} of ${TOOL_LIST_BUDGET} characters (${Math.round((100 * listTotal) / TOOL_LIST_BUDGET)}%), instructions ${instructions} of ${MAX_INSTRUCTIONS_LENGTH}`,
      table(["tool", "description", "input schema", "total", "share"], [...toolRows].sort((a, b) => b.total - a.total)
        .map((row) => [row.name, row.description, row.schema, row.total, `${Math.round((100 * row.total) / listTotal)}%`])),
      "",
      `Answers (~tokens at ${CHARS_PER_TOKEN} characters each; Claude Code warns from ${ANSWER_TOKEN_WARNING} and cuts at ${ANSWER_TOKEN_LIMIT})`,
      table(["tool", "call", "rows", "characters", "~tokens", ""], answers.map((row) => [
        row.tool, row.label, row.rows, row.chars, row.tokens,
        row.error !== undefined ? "ERROR" : row.tokens > ANSWER_TOKEN_LIMIT ? "OVER" : row.tokens > ANSWER_TOKEN_WARNING ? "warn" : "",
      ])),
      "",
    ].join("\n"));

    expect(answers.filter((row) => row.error !== undefined)).toEqual([]);
    expect(answers.filter((row) => row.tokens > ANSWER_TOKEN_LIMIT).map((row) => `${row.tool} (${row.label}): ~${row.tokens} tokens`)).toEqual([]);
  });
});
