import { env, introspectWorkflow } from "cloudflare:test";
import { InputRequiredCallToolResultV2Schema } from "@modelcontextprotocol/ext-tasks/core/v2";
import { CLIENT_CAPABILITIES_META_KEY, isSpecType, type ServerContext } from "@modelcontextprotocol/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SetupActions, SyncTask } from "../src/operations";
import { SYNC_OUTCOMES } from "../src/operations/operation";
import { setup as setupOperation } from "../src/operations/setup";
import { ROUND_MS, syncPrompt, syncPromptCodec, type SyncPromptState } from "../src/mcp/sync-prompt";
import { fetchAuthenticated, mcpRequest } from "./support/worker";

// Sync now as a URL elicitation on the tool call (src/mcp/sync-prompt.ts), for a client
// that shows URL elicitations but does not run tasks. Every answer is checked against a
// wire schema: the SDK's for a CallToolResult, the Tasks extension's (2026-07-28) for an
// input-required tool result.

/** A client with URL elicitations and no Tasks extension, as claude.ai declares. */
const PROMPT_CLIENT = { extensions: { "io.modelcontextprotocol/ui": {} }, elicitation: { form: {}, url: {} } };

interface Answer {
  result?: Record<string, unknown>;
  error?: { code: number; message: string };
}

async function callSync(extra: Record<string, unknown> = {}, args: Record<string, unknown> = { action: "sync" }): Promise<Answer> {
  const response = await fetchAuthenticated(mcpRequest(1, "tools/call", { name: "finance_setup", arguments: args, ...extra }, "finance_setup", PROMPT_CLIENT));
  return await response.json() as Answer;
}

interface Asked {
  resultType: string;
  requestState: string;
  inputRequests: { open_sync_link: { method: string; params: { mode: string; url: string; message: string } } };
}

async function ask(args?: Record<string, unknown>): Promise<Asked> {
  const { result, error } = await callSync({}, args);
  expect(error).toBeUndefined();
  expect(InputRequiredCallToolResultV2Schema.safeParse(result).success).toBe(true);
  return result as unknown as Asked;
}

afterEach(() => {
  vi.useRealTimers();
});

describe("Sync now as a prompt", () => {
  it("shows the owner the link, then answers the retried call with the sync's result", async () => {
    await using workflows = await introspectWorkflow(env.SYNC_WORKFLOW);
    const asked = await ask();
    expect(asked).toMatchObject({
      resultType: "input_required",
      requestState: expect.stringMatching(/^v1\./),
      inputRequests: { open_sync_link: { method: "elicitation/create", params: { mode: "url", url: expect.stringMatching(/^https:\/\/localhost\/link\/[A-Za-z0-9_-]{43}$/) } } },
    });
    expect(asked.inputRequests.open_sync_link.params).not.toHaveProperty("elicitationId");
    const { url } = asked.inputRequests.open_sync_link.params;

    // The owner accepts: the client retries with their answer and the state, and the server
    // waits for the sync the link starts.
    const retried = callSync({ inputResponses: { open_sync_link: { action: "accept" } }, requestState: asked.requestState });
    const opened = await fetchAuthenticated(new Request(url, { headers: { "CF-Connecting-IP": "203.0.113.7", "User-Agent": "Phone" } }));
    expect(opened.status).toBe(303);
    const [instance] = await workflows.get();
    await instance!.waitForStatus("complete");

    const { result, error } = await retried;
    expect(error).toBeUndefined();
    expect(isSpecType.CallToolResult(result)).toBe(true);
    expect(result).toMatchObject({ structuredContent: { result: "synced" } });
    expect(result).not.toHaveProperty("isError");
    // The link works once.
    expect((await fetchAuthenticated(new Request(url))).status).toBe(410);
  });

  it("says nothing was synced when the owner declines, and the link stops working", async () => {
    const asked = await ask();
    const { result } = await callSync({ inputResponses: { open_sync_link: { action: "decline" } }, requestState: asked.requestState });
    expect(result).toMatchObject({ isError: true, content: [{ type: "text", text: "The owner did not open the Sync now link, so nothing was synced." }] });
    expect((await fetchAuthenticated(new Request(asked.inputRequests.open_sync_link.params.url))).status).toBe(410);
  });

  it("asks again when the retry does not answer the link", async () => {
    const asked = await ask();
    const { result } = await callSync({ requestState: asked.requestState });
    expect(InputRequiredCallToolResultV2Schema.safeParse(result).success).toBe(true);
    expect(result).toMatchObject({ inputRequests: { open_sync_link: { params: { url: asked.inputRequests.open_sync_link.params.url } } } });
  });

  it("does not ask again a retry that no longer declares URL elicitations", async () => {
    const asked = await ask();
    const response = await fetchAuthenticated(mcpRequest(1, "tools/call", { name: "finance_setup", arguments: { action: "sync" }, requestState: asked.requestState }, "finance_setup", { elicitation: { form: {} } }));
    const { result } = await response.json() as Answer;
    expect(result).toMatchObject({ isError: true, content: [{ text: expect.stringContaining("call finance_setup sync again for a link") }] });
  });

  it("refuses requestState it did not sign, or signed for another call", async () => {
    const asked = await ask();
    const tampered = `${asked.requestState.slice(0, -2)}AA`;
    const forged = await callSync({ inputResponses: { open_sync_link: { action: "accept" } }, requestState: tampered });
    expect(forged.error).toMatchObject({ code: -32602, message: "Invalid or expired requestState" });

    // Signed, but for sync with full false: not a retry of a full sync.
    const other = await callSync({ inputResponses: { open_sync_link: { action: "accept" } }, requestState: asked.requestState }, { action: "sync", full: true });
    expect(other.result).toMatchObject({ isError: true, content: [{ text: expect.stringContaining("another call") }] });
  });

  it("leaves other actions and clients without URL elicitations as they were", async () => {
    const formOnly = await fetchAuthenticated(mcpRequest(1, "tools/call", { name: "finance_setup", arguments: { action: "sync" } }, "finance_setup", { elicitation: { form: {} } }));
    expect(((await formOnly.json()) as Answer).result).toMatchObject({ structuredContent: { result: "link" } });
    const named = await callSync({}, { action: "name_account", accountId: "no-such-account", name: "Pro" });
    expect(named.result).not.toHaveProperty("resultType", "input_required");
  });
});

describe("a sync prompt round", () => {
  const STATE: SyncPromptState = { tool: "finance_setup", action: "sync", full: false, taskId: "t".repeat(43) };
  const codec = syncPromptCodec(new Uint8Array(32).fill(7), "owner@example.test");

  function context(inputResponses?: Record<string, unknown>): ServerContext {
    return {
      mcpReq: { method: "tools/call", requestState: () => STATE, inputResponses, signal: new AbortController().signal },
    } as unknown as ServerContext;
  }

  function setupWith(state: SyncTask["state"]): SetupActions & { answers: string[] } {
    const answers: string[] = [];
    return {
      answers,
      syncTaskState: async () => ({ createdAt: Date.now(), updatedAt: Date.now(), expiresAt: Date.now() + 60_000, state }),
      answerSyncTask: async (_taskId: string, answer: string) => {
        answers.push(answer);
        return true;
      },
    } as unknown as SetupActions & { answers: string[] };
  }

  it("waits a round while the sync runs, then has the client retry with a fresh state alone", async () => {
    vi.useFakeTimers();
    const setup = setupWith({ status: "working", waitingFor: "sync" });
    const round = syncPrompt(setup, codec, { action: "sync" }, context({ open_sync_link: { action: "accept" } }));
    await vi.advanceTimersByTimeAsync(ROUND_MS);
    const result = await round;
    expect(setup.answers).toEqual(["accept"]);
    expect(InputRequiredCallToolResultV2Schema.safeParse(result).success).toBe(true);
    expect(result).toEqual({ resultType: "input_required", requestState: expect.stringMatching(/^v1\./) });
    expect(await codec.verify((result as { requestState: string }).requestState, context())).toEqual(STATE);
  });

  it("ends as declined when a task client cancelled it", async () => {
    const result = await syncPrompt(setupWith({ status: "cancelled" }), codec, { action: "sync" }, context());
    expect(result).toMatchObject({ isError: true, content: [{ text: expect.stringContaining("did not open") }] });
  });

  it("says so when the task's records are gone, rather than guessing what happened", async () => {
    const setup = { syncTaskState: async () => undefined, answerSyncTask: async () => false } as unknown as SetupActions;
    const result = await syncPrompt(setup, codec, { action: "sync" }, context());
    expect(result).toMatchObject({ isError: true, content: [{ text: expect.stringContaining("too old to report on") }] });
  });

  it("rides out a check that fails, and has the client retry when every check does", async () => {
    vi.useFakeTimers();
    let failures = 1;
    const flaky = {
      syncTaskState: async () => {
        if (failures-- > 0) throw new Error("D1_ERROR: SQLITE_BUSY");
        return { createdAt: Date.now(), updatedAt: Date.now(), expiresAt: Date.now() + 60_000, state: { status: "completed", outcome: "synced" } };
      },
    } as unknown as SetupActions;
    const round = syncPrompt(flaky, codec, { action: "sync" }, context());
    await vi.advanceTimersByTimeAsync(ROUND_MS);
    expect(await round).toMatchObject({ structuredContent: { result: "synced" } });

    const down = { syncTaskState: async () => { throw new Error("D1_ERROR: SQLITE_BUSY"); } } as unknown as SetupActions;
    const waiting = syncPrompt(down, codec, { action: "sync" }, context());
    await vi.advanceTimersByTimeAsync(ROUND_MS);
    expect(await waiting).toEqual({ resultType: "input_required", requestState: expect.stringMatching(/^v1\./) });
  });

  it("returns an error result without the error's own text when a step fails", async () => {
    const broken = { syncTask: async () => { throw new Error("D1_ERROR: no such table"); } } as unknown as SetupActions;
    const ctx = { mcpReq: { method: "tools/call", requestState: () => undefined, envelope: { [CLIENT_CAPABILITIES_META_KEY]: { elicitation: { url: {} } } } } } as unknown as ServerContext;
    const result = await syncPrompt(broken, codec, { action: "sync" }, ctx);
    expect(result).toEqual({ isError: true, content: [{ type: "text", text: "The request could not be completed. The Worker logs say why." }] });
  });

  it("binds requestState to the caller and the method", async () => {
    const minted = await codec.mint(STATE, context());
    expect(await codec.verify(minted, context())).toEqual(STATE);
    // A mismatch throws, which the SDK answers as invalid params.
    await expect(syncPromptCodec(new Uint8Array(32).fill(7), "someone@example.test").verify(minted, context())).rejects.toThrow("bind");
    const otherMethod = { mcpReq: { method: "prompts/get" } } as unknown as ServerContext;
    await expect(codec.verify(minted, otherMethod)).rejects.toThrow("bind");
  });

  it("returns every outcome as the tool's output schema allows", () => {
    for (const result of SYNC_OUTCOMES) expect(setupOperation.output.safeParse({ result }).success).toBe(true);
  });
});
