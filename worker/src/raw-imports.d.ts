// Files bundled as text by Vite's ?raw suffix (the skills served over MCP).
declare module "*?raw" {
  const text: string;
  export default text;
}

// MCP App pages (src/mcp/apps/), built by vite/mcp-app.ts into one HTML document.
declare module "*?mcp-app" {
  const html: string;
  export default html;
}
