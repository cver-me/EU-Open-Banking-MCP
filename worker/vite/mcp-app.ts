// Builds an MCP App page (src/mcp/apps/) into one self-contained HTML document, imported by
// the Worker as a string: `import html from "./apps/spending.ts?mcp-app"`. MCP Apps hosts show
// the page in a sandboxed iframe from that text alone, and Access guards every route of this
// Worker, so the script and styles are inlined rather than served as files.
import { build, type Plugin, type Rolldown } from "vite";

const SUFFIX = "?mcp-app";

export function mcpApp(): Plugin {
  return {
    name: "mcp-app",
    enforce: "pre",
    async resolveId(source, importer) {
      if (!source.endsWith(SUFFIX)) return null;
      const entry = await this.resolve(source.slice(0, -SUFFIX.length), importer, { skipSelf: true });
      return entry === null ? null : `${entry.id}${SUFFIX}`;
    },
    async load(id) {
      if (!id.endsWith(SUFFIX)) return null;
      const entry = id.slice(0, -SUFFIX.length);
      const output = await build({
        configFile: false,
        logLevel: "warn",
        build: {
          write: false,
          minify: true,
          target: "es2022",
          rolldownOptions: { input: entry, output: { format: "es", codeSplitting: false } },
        },
      }) as Rolldown.RolldownOutput | Rolldown.RolldownOutput[];
      const files = (Array.isArray(output) ? output : [output]).flatMap(({ output: parts }) => parts);
      const chunks = files.filter((file): file is Rolldown.OutputChunk => file.type === "chunk");
      if (chunks.length !== 1) throw new Error(`${entry} built into ${chunks.length} scripts; an MCP App page needs one`);
      const [chunk] = chunks as [Rolldown.OutputChunk];
      // Rebuild when any file the page is made of changes (cf dev).
      for (const module of chunk.moduleIds) if (!module.startsWith("\0")) this.addWatchFile(module);
      const assets = files.filter((file): file is Rolldown.OutputAsset => file.type === "asset");
      // Only styles go inline. Any other file (an image or font too big to inline) would be
      // missing in the host, which serves the page alone and lets it load nothing (an empty CSP).
      const other = assets.find((file) => !file.fileName.endsWith(".css"));
      if (other !== undefined) throw new Error(`${entry} needs ${other.fileName}, which an MCP App page can't load: inline it or leave it out`);
      const styles = assets.map((file) => String(file.source)).join("\n");
      return `export default ${JSON.stringify(page(chunk.code, styles))};`;
    },
  };
}

/** The document: the page's script builds everything inside <body>. */
function page(script: string, styles: string): string {
  // Inline text ends its element at the first closing tag, wherever it is.
  const safeScript = script.replaceAll("</script", "<\\/script");
  const safeStyles = styles.replaceAll("</style", "<\\/style");
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<style>${safeStyles}</style>
</head>
<body>
<script type="module">${safeScript}</script>
</body>
</html>
`;
}
