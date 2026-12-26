import type { AgyModelEntry, JsonRecord } from "../acp/acp.types.ts";
import { arrayField, isJsonRecord, stringField } from "../acp/acp-json.policy.ts";
import type { CodexRoster } from "./codex.types.ts";

/*
 * Pure protocol translation between Claude Desktop stream-json and `codex app-server` v2: model naming
 * (`claude-oai--6.2-sol` <-> `gpt-6.2-sol`), `model/list` roster parsing and the code a request is refused with. How
 * Codex's steps are drawn is `codex-items.policy.ts`.
 */

const CODEX_MODEL_PREFIX = "claude-oai--";
const CODEX_DEFAULT_CONTEXT_WINDOW = 272_000;
/** What the session refuses a JSON-RPC request with. */
const JSON_RPC_INTERNAL_ERROR = -32_603;
const MODEL_TIER_SUFFIX = /\[\d+[mk]\]$/iu;
const GPT_PREFIX = /^gpt-/iu;
const LEADING_DIGIT = /^\d/u;

/** Converts an upstream Codex model id (`gpt-6.2-sol`) into Desktop's `claude-oai--6.2-sol` id. */
function desktopCodexModelOf(upstream: string, prefix: string = CODEX_MODEL_PREFIX): string {
  return `${prefix}${upstream.replace(GPT_PREFIX, "")}`;
}

/** Resolves a Desktop Codex model id (`claude-oai--6.2-sol[1m]`) to the upstream Codex model name. */
function upstreamCodexModelOf(
  desktopModel: string | undefined,
  roster: CodexRoster,
  prefix: string = CODEX_MODEL_PREFIX,
): string | undefined {
  if (desktopModel === undefined || desktopModel.length === 0) {
    return roster.current;
  }
  let stripped = desktopModel;
  if (stripped.startsWith(prefix)) {
    stripped = stripped.slice(prefix.length);
  }
  stripped = stripped.replace(MODEL_TIER_SUFFIX, "");
  const exact = roster.models.find((entry) => entry.id === stripped);
  if (exact !== undefined) {
    return exact.id;
  }
  const withGpt = roster.models.find((entry) => entry.id === `gpt-${stripped}`);
  if (withGpt !== undefined) {
    return withGpt.id;
  }
  const neutralized = roster.models.find((entry) => entry.id.replace(GPT_PREFIX, "") === stripped);
  if (neutralized !== undefined) {
    return neutralized.id;
  }
  if (LEADING_DIGIT.test(stripped)) {
    return `gpt-${stripped}`;
  }
  return stripped;
}

function modelEntryOf(entry: JsonRecord): AgyModelEntry | undefined {
  const id = stringField(entry, "model") ?? stringField(entry, "id");
  if (id === undefined || id.length === 0 || entry.hidden === true) {
    return undefined;
  }
  const efforts = arrayField(entry, "supportedReasoningEfforts")
    .filter(isJsonRecord)
    .map((effort) => stringField(effort, "reasoningEffort"))
    .filter((name): name is string => name !== undefined && name.length > 0);
  return {
    id,
    label: stringField(entry, "displayName") ?? id,
    efforts,
    defaultEffort: stringField(entry, "defaultReasoningEffort"),
  };
}

/** Parses `codex app-server`'s `model/list` response into the shared `CodexRoster` shape. */
function codexRosterOf(result: JsonRecord): CodexRoster {
  const models: AgyModelEntry[] = [];
  let current: string | undefined;
  for (const entry of arrayField(result, "data").filter(isJsonRecord)) {
    const model = modelEntryOf(entry);
    if (model !== undefined) {
      models.push(model);
      if (entry.isDefault === true) {
        current = model.id;
      }
    }
  }
  return {
    models,
    contextWindow: CODEX_DEFAULT_CONTEXT_WINDOW,
    current: current ?? models[0]?.id,
  };
}

export {
  CODEX_DEFAULT_CONTEXT_WINDOW,
  CODEX_MODEL_PREFIX,
  codexRosterOf,
  desktopCodexModelOf,
  JSON_RPC_INTERNAL_ERROR,
  upstreamCodexModelOf,
};
