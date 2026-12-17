// Fakes of the Workers AI decision model shared by the tests.
import type { DecisionModel } from "../src/store/categorise";

/** A decision model whose model calls go to `run`; feedback and web search do nothing. */
export function modelWith(run: DecisionModel["run"]): DecisionModel {
  return { gatewayId: "test-gateway", run, gateway: () => ({ patchLog: async () => undefined }), websearch: async () => Response.json({ items: [] }) };
}

/** Answers a merchant-name call with every name cut by `drop` words (0: kept whole). */
export function merchantNamesCut(questions: Record<string, unknown>, drop = 0) {
  return Object.fromEntries(Object.keys(questions).map((name) => [name, { choice: `drop_${drop}`, probabilities: { [`drop_${drop}`]: 0.9 } }]));
}
