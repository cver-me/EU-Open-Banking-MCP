import { createExecutionContext, env, introspectWorkflow } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import worker from "../src/index";

type WorkerEnv = Env & Record<string, unknown>;

function context(email = "owner@x.test", aud = "app-aud"): ExecutionContext {
  const ctx = createExecutionContext();
  Object.defineProperty(ctx, "access", { value: { aud, getIdentity: async () => ({ email }) } });
  return ctx;
}

function fetchWorker(request: Request, workerEnv: WorkerEnv = env as WorkerEnv, ctx = context()): Promise<Response> {
  return worker.fetch(request as Parameters<typeof worker.fetch>[0], workerEnv as Env, ctx);
}

describe("owner check behind Access", () => {
  const ownerEnv = { ...env, ACCESS_AUD: "app-aud", ACCESS_OWNER_EMAILS: "owner@x.test" } as WorkerEnv;

  it("lets the owner through", async () => {
    const response = await fetchWorker(new Request("https://finance.test/setup"), ownerEnv);
    expect(response.status).toBe(200);
  });

  it("refuses another identity and another Access application before any route runs", async () => {
    for (const ctx of [context("intruder@x.test"), context("owner@x.test", "other-aud")]) {
      for (const path of ["/setup", "/mcp", "/sync"]) {
        const response = await fetchWorker(new Request(`https://finance.test${path}`, { method: "POST" }), ownerEnv, ctx);
        expect(response.status).toBe(403);
        expect(await response.json()).toEqual({ error: "owner_required" });
        expect(response.headers.get("Cache-Control")).toBe("no-store");
      }
    }
  });
});

describe("stored history routes", () => {
  it("shows the stored history and a sync button on /setup", async () => {
    const body = await (await fetchWorker(new Request("https://finance.test/setup"))).text();
    expect(body).toContain("<h2>Stored history</h2>");
    expect(body).toContain('<form method="post" action="/sync">');
  });

  it("asks for a full sync right after a bank is connected", async () => {
    const body = await (await fetchWorker(new Request("https://finance.test/setup?connected"))).text();
    expect(body).toContain("Press Sync now to save this bank's full history.");
    expect(body).toContain('<input type="hidden" name="full" value="1">');
    const usual = await (await fetchWorker(new Request("https://finance.test/setup"))).text();
    expect(usual).not.toContain("Press Sync now");
    expect(usual).not.toContain('name="full"');
  });

  it("accepts only a same-origin POST on /sync", async () => {
    expect((await fetchWorker(new Request("https://finance.test/sync"))).status).toBe(405);
    const crossSite = await fetchWorker(new Request("https://finance.test/sync", {
      method: "POST",
      headers: { Origin: "https://evil.test" },
    }));
    expect(crossSite.status).toBe(403);
  });

  it("starts the sync Workflow on a same-origin POST and shows its progress on /setup", async () => {
    await using workflows = await introspectWorkflow(env.SYNC_WORKFLOW);
    // No bank is connected in tests, so the run records setup_required and saves nothing.
    const response = await fetchWorker(new Request("https://finance.test/sync", {
      method: "POST",
      headers: { Origin: "https://finance.test" },
    }));
    expect(response.status).toBe(303);
    const location = response.headers.get("Location")!;
    expect(location).toMatch(/^\/setup\?sync=manual-\d{13}-[0-9a-f]{8}$/);
    const [instance] = await workflows.get();
    await instance!.waitForStatus("complete");
    const page = await (await fetchWorker(new Request(`https://finance.test${location}`))).text();
    expect(page).toContain("Sync done.");
    expect(page).toMatch(/Last sync .* \(manual\)/);
    // A made-up ID shows nothing.
    const other = await (await fetchWorker(new Request("https://finance.test/setup?sync=../../x"))).text();
    expect(other).not.toContain("Sync done.");
  });
});

describe("a broken stored history switches bank data off", () => {
  const OTHER_KEY = btoa(String.fromCharCode(...new Uint8Array(32).fill(9)));

  // Data tools over MCP and the API refuse too (test/api.test.ts), while the status tool explains.
  async function expectRefused(workerEnv: WorkerEnv, failure: string) {
    const response = await fetchWorker(new Request("https://finance.test/sync", {
      method: "POST", headers: { Origin: "https://finance.test" },
    }), workerEnv);
    // /sync is the Sync now form: it answers with the setup error page.
    expect(response.status).toBe(503);
    expect(await response.text()).toContain(`unavailable (${failure})`);
    const page = await (await fetchWorker(new Request("https://finance.test/setup"), workerEnv)).text();
    expect(page).toContain(`Stored history is unavailable (<code>${failure}</code>)`);
  }

  it("when the key is replaced", async () => {
    // Opening with the real key first records the key check.
    expect((await fetchWorker(new Request("https://finance.test/setup"))).status).toBe(200);
    await expectRefused({ ...env, STORE_ENCRYPTION_KEY: OTHER_KEY } as WorkerEnv, "key_mismatch");
  });

  it("when the key is missing or unreadable", async () => {
    const { STORE_ENCRYPTION_KEY: _key, ...withoutKey } = env as WorkerEnv;
    await expectRefused(withoutKey as WorkerEnv, "key_missing");
    const unreadable = { get: async () => { throw new Error("secret not found"); } };
    await expectRefused({ ...env, STORE_ENCRYPTION_KEY: unreadable } as WorkerEnv, "key_missing");
  });

  it("when the database binding is missing", async () => {
    const { FINANCE_DB: _db, ...withoutDb } = env as WorkerEnv;
    await expectRefused(withoutDb as WorkerEnv, "database_missing");
  });
});
