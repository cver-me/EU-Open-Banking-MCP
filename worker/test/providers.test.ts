import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { configuredProviders, type ProviderEnv } from "../src/providers/registry";

const KEY_BASE64 = btoa(String.fromCharCode(...new Uint8Array(32).fill(7)));
const EU = {
  ENABLE_BANKING_APPLICATION_ID: "00000000-0000-4000-8000-000000000000",
  ENABLE_BANKING_PRIVATE_KEY_PEM: "-----BEGIN PRIVATE KEY-----\nx\n-----END PRIVATE KEY-----",
};
const UK = {
  TRUELAYER_CLIENT_ID: "personalfinance-abc123",
  TRUELAYER_CLIENT_SECRET: "secret",
  TOKEN_ENCRYPTION_KEY: KEY_BASE64,
};

function providerNames(vars: Partial<ProviderEnv>) {
  return configuredProviders({ FINANCE_DB: env.FINANCE_DB, ...vars }).map(({ name }) => name);
}

describe("configuredProviders", () => {
  it.each([
    ["none", {}, []],
    ["EU only", EU, ["enable_banking"]],
    ["UK only", UK, ["truelayer"]],
    ["both", { ...EU, ...UK }, ["enable_banking", "truelayer"]],
    // Empty strings are how an unset secret can appear in local .dev.vars files.
    ["empty values", { ENABLE_BANKING_APPLICATION_ID: "", TRUELAYER_CLIENT_ID: "" }, []],
    // The encryption key is a shared setting, not part of any one provider.
    ["only TOKEN_ENCRYPTION_KEY", { TOKEN_ENCRYPTION_KEY: KEY_BASE64 }, []],
  ])("enables providers for %s", (_label, vars, expected) => {
    expect(providerNames(vars)).toEqual(expected);
  });

  it.each([
    ["Enable Banking", { ENABLE_BANKING_APPLICATION_ID: EU.ENABLE_BANKING_APPLICATION_ID }],
    ["TrueLayer", { TRUELAYER_CLIENT_ID: "abc" }],
    ["TrueLayer with a short key", { ...UK, TOKEN_ENCRYPTION_KEY: btoa("short") }],
    ["TrueLayer without TOKEN_ENCRYPTION_KEY", { TRUELAYER_CLIENT_ID: "abc", TRUELAYER_CLIENT_SECRET: "secret" }],
  ])("rejects a partial or invalid %s configuration", (_label, vars) => {
    expect(() => providerNames(vars)).toThrow();
  });

  it("routes account IDs to the provider that issued them", () => {
    const [enableBanking, trueLayer] = configuredProviders({ FINANCE_DB: env.FINANCE_DB, ...EU, ...UK });
    expect(enableBanking!.ownsAccountId("11111111-1111-4111-8111-111111111111")).toBe(true);
    expect(enableBanking!.ownsAccountId("tl-a-abc")).toBe(false);
    expect(trueLayer!.ownsAccountId("tl-a-abc")).toBe(true);
    expect(trueLayer!.ownsAccountId("11111111-1111-4111-8111-111111111111")).toBe(false);
  });
});
