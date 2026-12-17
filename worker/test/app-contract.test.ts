// The spending chart page's types (src/mcp/apps/spending-contract.ts) are written for a browser
// build that can't read the tools' schemas; here, in the Worker's build, they are held to them.
// A tool that adds, renames or narrows what the page sends or reads fails the typecheck.
import { describe, expect, expectTypeOf, it } from "vitest";
import type { z } from "zod";
import { type Args, type Breakdown, type Search, SEARCH_TOOL, searchArguments, SPENDING_TOOL } from "../src/mcp/apps/spending-contract";
import { MCP_OPERATIONS } from "../src/operations";
import { showSpending, showSpendingInput } from "../src/operations/analysis";
import { searchTransactions } from "../src/operations/records";

describe("the spending chart page's contract", () => {
  it("sends finance_show_spending exactly its arguments", () => {
    expectTypeOf<Args>().toEqualTypeOf<z.output<typeof showSpendingInput>>();
    expectTypeOf<Args>().toExtend<z.input<typeof showSpending.input>>();
  });

  it("reads only what the tools answer", () => {
    expectTypeOf<z.output<typeof showSpending.output>>().toExtend<Breakdown>();
    expectTypeOf<z.output<typeof searchTransactions.output>>().toExtend<Search>();
  });

  it("asks finance_search_transactions for a group with arguments it takes", () => {
    expectTypeOf<ReturnType<typeof searchArguments>>().toExtend<z.input<typeof searchTransactions.input>>();
  });

  it("calls tools that exist", () => {
    expect([SPENDING_TOOL, SEARCH_TOOL]).toEqual([showSpending.name, searchTransactions.name]);
    expect(MCP_OPERATIONS.map(({ name }) => name)).toEqual(expect.arrayContaining([SPENDING_TOOL, SEARCH_TOOL]));
  });
});
