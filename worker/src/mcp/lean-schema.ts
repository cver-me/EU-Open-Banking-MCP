// A tool's schemas as tools/list gives them: every client sends the input schemas to the model with
// each conversation, and code-mode clients read the output schemas too. MCP reads a schema without
// $schema as JSON Schema 2020-12, the draft zod writes, so the URL zod puts on each one is left out.
import type { StandardSchemaWithJSON } from "@modelcontextprotocol/server";

/** `schema`, checked as it is, whose JSON Schema leaves out the $schema URL. */
export function leanSchema<Input, Output>(schema: StandardSchemaWithJSON<Input, Output>): StandardSchemaWithJSON<Input, Output> {
  const standard = schema["~standard"];
  return {
    "~standard": {
      ...standard,
      jsonSchema: {
        input: (options) => withoutDraft(standard.jsonSchema.input(options)),
        output: (options) => withoutDraft(standard.jsonSchema.output(options)),
      },
    },
  };
}

function withoutDraft({ $schema: _draft, ...schema }: Record<string, unknown>): Record<string, unknown> {
  return schema;
}
