import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { StoredSessionStore } from "../src/providers/enable-banking/session-store";
import { connectionRecords } from "../src/store/connection-records";

const KEY = "enable-banking-session-ids-v1";
const FIRST = "11111111-1111-4111-8111-111111111111";
const SECOND = "22222222-2222-4222-8222-222222222222";
const records = connectionRecords(env.FINANCE_DB);

beforeEach(async () => {
  await records.delete(KEY);
});

describe("StoredSessionStore", () => {
  it("stores only unique session IDs and removes them", async () => {
    const store = new StoredSessionStore(records);
    await store.add(FIRST);
    await store.add(FIRST);
    await store.add(SECOND);
    expect(await store.list()).toEqual([FIRST, SECOND]);

    await store.remove(FIRST);
    expect(await store.list()).toEqual([SECOND]);
  });

  it("rejects malformed stored configuration", async () => {
    await records.put(KEY, JSON.stringify(["not-a-uuid"]));
    await expect(new StoredSessionStore(records).list()).rejects.toThrow();
  });
});
