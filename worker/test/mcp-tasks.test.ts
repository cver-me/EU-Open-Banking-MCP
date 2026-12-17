import { env, introspectWorkflow } from "cloudflare:test";
import { CallToolResultV2Schema, CreateTaskResultV2Schema, GetTaskResultV2Schema } from "@modelcontextprotocol/ext-tasks/core/v2";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fetchAuthenticated, mcpRequest } from "./support/worker";

// Sync now as an MCP task (src/mcp/tasks.ts): the client shows the owner the link and follows
// the sync it starts. Every answer is checked against the Tasks extension's own schemas, and a
// finished task's result against the CallToolResult schema the extension's client decodes it with.

const TASKS = { "io.modelcontextprotocol/tasks": {} };
/** A client that takes sync tasks: the Tasks extension and URL elicitations. */
const TASK_CLIENT = { extensions: TASKS, elicitation: { url: {} } };

interface RpcAnswer {
  result?: Record<string, unknown> & { taskId?: string; status?: string };
  error?: { code: number; message: string };
}

async function rpc(method: string, params: Record<string, unknown>, capabilities: Record<string, unknown> = TASK_CLIENT): Promise<RpcAnswer> {
  const name = (params.taskId ?? params.name) as string | undefined;
  const response = await fetchAuthenticated(mcpRequest(1, method, params, name, capabilities));
  return await response.json() as RpcAnswer;
}

async function startSyncTask(capabilities: Record<string, unknown> = TASK_CLIENT): Promise<RpcAnswer> {
  return rpc("tools/call", { name: "finance_setup", arguments: { action: "sync" } }, capabilities);
}

type Polled = Record<string, unknown> & { status: string; lastUpdatedAt: string };

/** tasks/get, checked against the extension's schemas. */
async function poll(taskId: string, capabilities: Record<string, unknown> = TASK_CLIENT): Promise<Polled> {
  const { result, error } = await rpc("tasks/get", { taskId }, capabilities);
  expect(error).toBeUndefined();
  expect(GetTaskResultV2Schema.safeParse(result).success).toBe(true);
  if (result?.status === "completed") expect(CallToolResultV2Schema.safeParse(result.result).success).toBe(true);
  return result as Polled;
}

function linkOf(polled: Polled): string {
  return (polled.inputRequests as { open_sync_link: { params: { url: string } } }).open_sync_link.params.url;
}

afterEach(() => {
  vi.useRealTimers();
});

describe("Sync now as an MCP task", () => {
  it("advertises the Tasks extension", async () => {
    const { result } = await rpc("server/discover", {});
    expect(result).toMatchObject({ capabilities: { extensions: TASKS } });
  });

  it("asks the owner to open the link, then follows the sync it starts to the end", async () => {
    await using workflows = await introspectWorkflow(env.SYNC_WORKFLOW);
    const created = (await startSyncTask()).result!;
    expect(CreateTaskResultV2Schema.safeParse(created).success).toBe(true);
    expect(created).toMatchObject({ resultType: "task", status: "input_required", taskId: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/) });
    const taskId = created.taskId!;

    // Every poll shows the same request until the client answers it.
    const waiting = await poll(taskId);
    expect(waiting).toMatchObject({
      status: "input_required",
      pollIntervalMs: 5000,
      inputRequests: { open_sync_link: { method: "elicitation/create", params: { mode: "url", url: expect.stringMatching(/^https:\/\/localhost\/link\/[A-Za-z0-9_-]{43}$/) } } },
    });
    const url = linkOf(waiting);
    expect(url).not.toContain(taskId);
    // 2026-07-28 URL elicitations have no elicitationId.
    expect((waiting.inputRequests as { open_sync_link: { params: object } }).open_sync_link.params).not.toHaveProperty("elicitationId");
    expect((await poll(taskId)).inputRequests).toEqual(waiting.inputRequests);
    // A poll from a request that does not declare URL elicitations is not sent the link.
    const withoutUrl = await poll(taskId, { extensions: TASKS });
    expect(withoutUrl).toMatchObject({ status: "working" });
    expect(withoutUrl).not.toHaveProperty("inputRequests");

    // The client showed it: the task waits for the owner to open it, and says when that changed.
    vi.useFakeTimers({ toFake: ["Date"], shouldAdvanceTime: true });
    vi.setSystemTime(Date.now() + 60_000);
    expect((await rpc("tasks/update", { taskId, inputResponses: { open_sync_link: { action: "accept" } } })).result).toMatchObject({ resultType: "complete" });
    const accepted = await poll(taskId);
    expect(accepted).toMatchObject({ status: "working", statusMessage: "Waiting for the owner to open the Sync now link." });
    expect(accepted).not.toHaveProperty("inputRequests");
    expect(Date.parse(accepted.lastUpdatedAt)).toBeGreaterThan(Date.parse(waiting.lastUpdatedAt));
    vi.useRealTimers();

    // The owner opens it in their browser: the sync starts with their presence, under the task's run.
    const opened = await fetchAuthenticated(new Request(url, { headers: { "CF-Connecting-IP": "203.0.113.7", "User-Agent": "Phone" } }));
    expect(opened.status).toBe(303);
    expect(opened.headers.get("Location")).toMatch(/^\/done\?sync=manual-\d{13}-[0-9a-f]{8}$/);
    const [instance] = await workflows.get();
    await instance!.waitForStatus("complete");

    const done = await poll(taskId);
    expect(done).toMatchObject({ status: "completed", statusMessage: "Sync done.", result: { resultType: "complete", structuredContent: { result: "synced" } } });
    expect(done).not.toHaveProperty("pollIntervalMs");
    // Once ended, it stays as it ended.
    await rpc("tasks/cancel", { taskId });
    expect(await poll(taskId)).toEqual(done);
    // The link works once.
    expect((await fetchAuthenticated(new Request(url))).status).toBe(410);
  });

  it("gives the link as before to a client without URL elicitations", async () => {
    // One with URL elicitations but not Tasks gets the prompt instead (mcp-sync-prompt.test.ts).
    for (const capabilities of [{}, { extensions: TASKS }, { extensions: TASKS, elicitation: { form: {} } }]) {
      const { result } = await startSyncTask(capabilities);
      expect(result).toMatchObject({ structuredContent: { result: "link", link: expect.stringMatching(/\/link\//) } });
      expect(result).not.toHaveProperty("taskId");
    }
  });

  it("gives the link to a 2025-era client, which declares capabilities only at initialize", async () => {
    const response = await fetchAuthenticated(new Request("https://localhost/mcp", {
      method: "POST",
      headers: { Accept: "application/json, text/event-stream", "Content-Type": "application/json", Host: "localhost" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "finance_setup", arguments: { action: "sync" } } }),
    }));
    const data = (await response.text()).split("\n").find((line) => line.startsWith("data: "))?.slice("data: ".length);
    const { result } = JSON.parse(data ?? "null") as RpcAnswer;
    expect(result).toMatchObject({ structuredContent: { result: "link" } });
    expect(result).not.toHaveProperty("resultType", "task");
  });

  it("answers every other call from a task client as the tool does", async () => {
    const named = await rpc("tools/call", { name: "finance_setup", arguments: { action: "name_account", accountId: "no-such-account", name: "Pro" } });
    expect(named.result).not.toHaveProperty("taskId");
    expect(named.result).toMatchObject({ isError: true });
    const status = await rpc("tools/call", { name: "finance_get_status", arguments: {} });
    expect(status.result).toMatchObject({ structuredContent: expect.any(Object) });
    expect(status.result).not.toHaveProperty("taskId");
  });

  it("checks the arguments as the tool does before making a task", async () => {
    const { result } = await rpc("tools/call", { name: "finance_setup", arguments: { action: "sync", full: "yes" } });
    expect(result).toMatchObject({ isError: true, content: [{ text: expect.stringContaining("Input validation error") }] });
    expect(result).not.toHaveProperty("taskId");
  });

  it("says nothing was synced when the owner declines, and the link stops working", async () => {
    const taskId = (await startSyncTask()).result!.taskId!;
    const url = linkOf(await poll(taskId));
    await rpc("tasks/update", { taskId, inputResponses: { open_sync_link: { action: "decline" } } });
    // A second answer, or one to a key never asked, changes nothing.
    await rpc("tasks/update", { taskId, inputResponses: { open_sync_link: { action: "accept" }, other: { action: "accept" } } });
    expect(await poll(taskId)).toMatchObject({
      status: "completed",
      result: { isError: true, content: [{ type: "text", text: "The owner did not open the Sync now link, so nothing was synced." }] },
    });
    expect((await fetchAuthenticated(new Request(url))).status).toBe(410);
    // An ended task is not cancelled after the fact.
    await rpc("tasks/cancel", { taskId });
    expect(await poll(taskId)).toMatchObject({ status: "completed" });
  });

  it("ends the wait when cancelled before the link is opened", async () => {
    const taskId = (await startSyncTask()).result!.taskId!;
    const url = linkOf(await poll(taskId));
    expect((await rpc("tasks/cancel", { taskId })).result).toMatchObject({ resultType: "complete" });
    expect(await poll(taskId)).toMatchObject({ status: "cancelled" });
    expect((await fetchAuthenticated(new Request(url))).status).toBe(410);
  });

  it("says nothing was synced when the link was not opened in time", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const taskId = (await startSyncTask()).result!.taskId!;
    await rpc("tasks/update", { taskId, inputResponses: { open_sync_link: { action: "accept" } } });
    vi.setSystemTime(Date.now() + 32 * 60_000);
    const expired = await poll(taskId);
    expect(expired).toMatchObject({
      status: "completed",
      result: { isError: true, content: [{ text: expect.stringContaining("was not opened within 30 minutes") }] },
    });
    // A late answer does not change how it ended.
    await rpc("tasks/update", { taskId, inputResponses: { open_sync_link: { action: "decline" } } });
    expect(await poll(taskId)).toEqual(expired);
    // The task itself is gone once its time is up.
    vi.setSystemTime(Date.now() + 3 * 60 * 60_000);
    expect((await rpc("tasks/get", { taskId })).error).toMatchObject({ code: -32602 });
  });

  it("refuses tasks requests from a client without the extension, and unknown tasks", async () => {
    const taskId = (await startSyncTask()).result!.taskId!;
    for (const method of ["tasks/get", "tasks/update", "tasks/cancel"]) {
      expect((await rpc(method, { taskId, inputResponses: {} }, {})).error).toMatchObject({ code: -32021 });
      expect((await rpc(method, { taskId: "A".repeat(43), inputResponses: {} })).error).toMatchObject({ code: -32602 });
    }
  });
});

