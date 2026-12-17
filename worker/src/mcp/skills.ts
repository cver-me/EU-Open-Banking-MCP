// Skills served over MCP (the io.modelcontextprotocol/skills extension): longer guidance a
// client loads only when a task needs it, so the server instructions and tool descriptions
// can stay short. Each skill is a folder under src/mcp/skills, bundled as text.
import { memorySkillFiles, SkillsExtension, type SkillCatalog } from "@modelcontextprotocol/server/ext/skills";
import bankConnections from "./skills/bank-connections/SKILL.md?raw";

export const SKILL_FILES: Record<string, string> = {
  "bank-connections/SKILL.md": bankConnections,
};

let catalog: Promise<SkillCatalog> | undefined;

/** The catalog, built once per isolate (it hashes every file). strict: a malformed skill is an error, not a warning. */
export function financeSkills(): Promise<SkillCatalog> {
  catalog ??= SkillsExtension.load(memorySkillFiles(SKILL_FILES), {
    strict: true,
    // The skills change only with a deploy; private, because they are served behind the owner's login.
    cacheHint: { ttlMs: 60 * 60 * 1000, cacheScope: "private" },
  }).catch((error: unknown) => {
    catalog = undefined;
    throw error;
  });
  return catalog;
}
