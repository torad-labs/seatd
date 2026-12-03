import type { JsonRecord, JsonValue } from "./acp.types.ts";
import { recordField } from "./acp-json.policy.ts";

/*
 * What `seatd-pipe --codex` gives Codex as `developerInstructions` (Desktop's `appendSystemPrompt`, the connected
 * Desktop MCP servers and the gateway's model ids), and how `agy acp` says it takes an appended system prompt and
 * is handed one. What a `seatd-pipe --acp` session appends is its brief (`acp-brief.policy.ts`).
 */

function textPartsOf(value: JsonValue | undefined): readonly string[] {
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed.length > 0) {
      return [trimmed];
    }
    return [];
  }
  if (!Array.isArray(value)) {
    return [];
  }
  const parts: string[] = [];
  for (const entry of value) {
    if (typeof entry === "string") {
      const trimmed = entry.trim();
      if (trimmed.length > 0) {
        parts.push(trimmed);
      }
    }
  }
  return parts;
}

/** Extracts non-empty `appendSystemPrompt` strings (or string arrays) from Desktop's `initialize`, for Codex alone. */
function desktopGuidanceOf(request: JsonRecord): string | undefined {
  const parts = textPartsOf(request.appendSystemPrompt);
  if (parts.length === 0) {
    return undefined;
  }
  return parts.join("\n\n");
}

/** Whether `agy acp` advertises `_meta.antigravity.systemPrompt.append: true` in its `initialize` result. */
function supportsNativeSystemPromptAppend(helloResult: JsonRecord): boolean {
  const caps = recordField(helloResult, "agentCapabilities");
  const meta = recordField(caps, "_meta");
  const antigravity = recordField(meta, "antigravity");
  const systemPrompt = recordField(antigravity, "systemPrompt");
  return systemPrompt?.append === true;
}

/** Wraps an additive system prompt string into `agy acp`'s `_meta.antigravity.systemPrompt.append` payload. */
function antigravitySystemPromptMetaOf(append: string | undefined): JsonRecord | undefined {
  if (append === undefined || append.trim().length === 0) {
    return undefined;
  }
  return { antigravity: { systemPrompt: { append } } };
}

function sortedNamesOf(names: readonly string[]): readonly string[] {
  return [...new Set(names)].sort((left, right) => left.localeCompare(right));
}

/** Builds Codex `developerInstructions` by keeping Desktop's guidance and noting connected Desktop MCP servers. */
function codexDeveloperInstructionsOf(options: {
  readonly desktopGuidance: string | undefined;
  readonly sdkServerNames: readonly string[];
  readonly gatewayModelsNote?: string | undefined;
}): string | undefined {
  const sections: string[] = [];
  const desktop = options.desktopGuidance?.trim();
  if (desktop !== undefined && desktop.length > 0) {
    sections.push(desktop);
  }
  if (options.sdkServerNames.length > 0) {
    const listed = sortedNamesOf(options.sdkServerNames).join(", ");
    sections.push(
      `Claude Desktop in-app MCP servers are connected (${listed}). Using these Desktop tools is recommended whenever the task calls for Desktop panes, turn plans/wrap-up, PR tracking, visible terminal tabs, scheduled tasks, or managing Desktop sessions.`,
    );
  }
  if (options.gatewayModelsNote !== undefined && options.gatewayModelsNote.length > 0) {
    sections.push(options.gatewayModelsNote);
  }
  if (sections.length === 0) {
    return undefined;
  }
  return sections.join("\n\n");
}

export {
  antigravitySystemPromptMetaOf,
  codexDeveloperInstructionsOf,
  desktopGuidanceOf,
  supportsNativeSystemPromptAppend,
};
