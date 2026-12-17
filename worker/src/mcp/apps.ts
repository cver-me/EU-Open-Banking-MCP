// MCP Apps (the io.modelcontextprotocol/ui extension): tools whose result a host such as
// Claude or ChatGPT shows as an interactive page, in a sandboxed iframe. A tool names its page
// in _meta.ui.resourceUri; the page is a ui:// resource of one self-contained HTML document,
// built from src/mcp/apps/ by vite/mcp-app.ts. Hosts without the extension show the tool's
// answer as they show any other.
import type { McpUiEntrypoint } from "@modelcontextprotocol/ext-apps";
import { registerAppResource, RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
import { showSpending } from "../operations/analysis";
import spendingPage from "./apps/spending.ts?mcp-app";

/**
 * Each app tool's page, served as a ui:// resource, and where the owner can open it without
 * asking the model: from the host's own list of apps (global) or inside a conversation (thread).
 * The host then calls the tool with no arguments, so every argument needs a default.
 */
export const APPS: ReadonlyArray<{ tool: string; uri: string; name: string; description: string; html: string; entrypoints: McpUiEntrypoint[] }> = [
  {
    tool: showSpending.name,
    uri: "ui://finance/spending.html",
    name: "Spending chart",
    description: "The interactive chart finance_show_spending shows",
    html: spendingPage,
    entrypoints: [{ type: "global" }, { type: "thread" }],
  },
];

export function registerAppPages(server: McpServer): void {
  for (const { uri, name, description, html } of APPS) {
    registerAppResource(server, name, uri, { description }, () => ({
      contents: [{
        uri,
        mimeType: RESOURCE_MIME_TYPE,
        text: html,
        // Everything is inline and the page reaches the Worker only through the host's tool
        // calls: it asks for no network or outside resources (an empty CSP allowance).
        _meta: { ui: { csp: {}, prefersBorder: false } },
      }],
    }));
  }
}
