import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";
import { mcpApp } from "./vite/mcp-app.ts";

// This file runs in Node; the project's types are the Workers runtime's, without Node's.
declare const process: { env: Record<string, string | undefined> };

const TEST_APPLICATION_ID = "00000000-0000-4000-8000-000000000000";
// Fixed and public: seals the stored history in tests only.
const TEST_STORE_KEY = "AQIDBAUGBwgJCgsMDQ4PEBESExQVFhcYGRobHB0eHyA=";
const TEST_PRIVATE_KEY =
  "-----BEGIN PRIVATE KEY-----\nnot-used-before-provider-tests\n-----END PRIVATE KEY-----";

process.env.ENABLE_BANKING_APPLICATION_ID = TEST_APPLICATION_ID;
process.env.ENABLE_BANKING_PRIVATE_KEY_PEM = TEST_PRIVATE_KEY;
process.env.STORE_ENCRYPTION_KEY = TEST_STORE_KEY;

// The same migrations `bun run deploy` applies, applied to the test database before each file.
const migrations = await readD1Migrations("./migrations");

export default defineConfig({
  plugins: [
    // Builds the MCP App pages the Worker imports (vite/mcp-app.ts), as vite.config.ts does.
    mcpApp(),
    cloudflareTest({
      // Reads the Worker settings from cloudflare.config.ts.
      config: true,
      miniflare: {
        bindings: {
          ENABLE_BANKING_APPLICATION_ID: TEST_APPLICATION_ID,
          ENABLE_BANKING_PRIVATE_KEY_PEM: TEST_PRIVATE_KEY,
          STORE_ENCRYPTION_KEY: TEST_STORE_KEY,
          TEST_MIGRATIONS: migrations,
        },
      },
    }),
  ],
  test: {
    // The Worker's tests; the scripts' own run in Node with `bun test scripts`.
    include: ["test/**/*.test.ts"],
    restoreMocks: true,
    setupFiles: ["./test/apply-migrations.ts"],
  },
});
