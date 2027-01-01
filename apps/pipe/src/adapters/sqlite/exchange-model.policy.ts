import type { JsonRecord } from "../../acp/acp-json.types.ts";

// Only catalog tokens can appear verbatim. These patterns never govern model selection.
const catalogModel =
  /^(?:gemini-(?:helium|4-neon|4-carbon)(?:-(?:minimal|low|medium|high|xhigh|max))?|claude-antigravity--gem-(?:helium|4-neon|4-carbon)(?:\[1m\])?)$/u;
const nativeModelId = /^[\w.-]+$/u;
const catalogEffort = /^(?:minimal|low|medium|high|xhigh|max)$/u;

function modelField(
  key: "requestedModel" | "selectedModel" | "requestedEffort",
  token: unknown,
  alias: (id: string) => string,
): JsonRecord {
  if (typeof token !== "string" || token.trim().length === 0) {
    return {};
  }
  const isEffort = key === "requestedEffort";
  if ((isEffort && catalogEffort.test(token)) || (!isEffort && catalogModel.test(token))) {
    return { [key]: token };
  }
  return { [`${key}Alias`]: alias(token) };
}

/** What the answer to a model request says: the name that was typed as the program's own model command. It says the
 * line was typed. It is never the model the program is on, which only the program shows. */
function typedModel(facts: JsonRecord, alias: (id: string) => string): JsonRecord {
  const model = facts.requested_model;
  if (facts.source !== "native_command" || typeof model !== "string" || !nativeModelId.test(model)) {
    return {};
  }
  return {
    source: "native_command",
    model: alias(model),
    ...modelField("requestedModel", model, alias),
  };
}

export { modelField, typedModel };
