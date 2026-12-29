import type { JsonRecord } from "./acp.types.ts";
import { textPartsOf } from "./acp-brief.policy.ts";

/*
 * What `seatd-pipe --codex` gives Codex as `developerInstructions` (Desktop's `appendSystemPrompt`, the connected
 * Desktop MCP servers and the gateway's model ids). What a `seatd-pipe --agy` session appends is its brief
 * (`acp-brief.policy.ts`).
 */

/** Extracts non-empty `appendSystemPrompt` strings (or string arrays) from Desktop's `initialize`, for Codex alone. */
function desktopGuidanceOf(request: JsonRecord): string | undefined {
  const parts = textPartsOf(request.appendSystemPrompt).map((part) => part.trim());
  if (parts.length === 0) {
    return undefined;
  }
  return parts.join("\n\n");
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
  if (options.desktopGuidance !== undefined) {
    sections.push(options.desktopGuidance);
  }
  if (options.sdkServerNames.length > 0) {
    const listed = sortedNamesOf(options.sdkServerNames).join(", ");
    sections.push(
      `Claude Desktop in-app MCP servers are connected (${listed}). Using these Desktop tools is recommended whenever the task calls for Desktop panes, turn plans/wrap-up, PR tracking, visible terminal tabs, scheduled tasks, or managing Desktop sessions.`,
    );
  }
  if (options.gatewayModelsNote !== undefined) {
    sections.push(options.gatewayModelsNote);
  }
  if (sections.length === 0) {
    return undefined;
  }
  return sections.join("\n\n");
}

export { codexDeveloperInstructionsOf, desktopGuidanceOf };
