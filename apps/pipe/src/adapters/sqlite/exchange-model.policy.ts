import type { JsonRecord } from "../../acp/acp-json.types.ts";

// Only catalog tokens can appear verbatim. These patterns never govern model selection.
const catalogModel =
  /^(?:gemini-(?:helium|4-neon|4-carbon)(?:-(?:minimal|low|medium|high|xhigh|max))?|claude-antigravity--gem-(?:helium|4-neon|4-carbon)(?:\[1m\])?)$/u;
const nativeModelId = /^[\w.-]+$/u;
const catalogEffort = /^(?:minimal|low|medium|high|xhigh|max)$/u;

function modelField(
  key: "requestedModel" | "selectedModel" | "requestedEffort" | "effort",
  token: unknown,
  alias: (id: string) => string,
): JsonRecord {
  if (typeof token !== "string" || token.trim().length === 0) {
    return {};
  }
  const isEffort = key === "requestedEffort" || key === "effort";
  if ((isEffort && catalogEffort.test(token)) || (!isEffort && catalogModel.test(token))) {
    return { [key]: token };
  }
  return { [`${key}Alias`]: alias(token) };
}

function pickerEvidence(facts: JsonRecord, alias: (id: string) => string): JsonRecord {
  const model = facts.selected_model;
  if (facts.source !== "native_picker" || typeof model !== "string" || !nativeModelId.test(model)) {
    return {};
  }
  return {
    source: "native_picker",
    ownerSelection: true,
    model: alias(model),
    ...modelField("selectedModel", model, alias),
    ...modelField("effort", facts.effort, alias),
  };
}

export { modelField, pickerEvidence };
