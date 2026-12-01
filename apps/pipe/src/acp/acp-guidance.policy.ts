import type { JsonRecord, JsonValue, SdkMcpManifest } from "./acp.types.ts";
import { recordField, stringField } from "./acp-json.policy.ts";
import { mcpToolReferenceForInstructions } from "./acp-mcp-reference.policy.ts";
import { BUILT_IN_SHARE, isEagerTool, shareOfServer, toolNamesOf } from "./acp-mcp-share.policy.ts";
import type { McpShare } from "./acp-mcp-share.types.ts";

/*
 * Appended guidance policy for Claude Desktop sessions running on `agy` (`seatd-pipe --acp`) or Codex
 * (`seatd-pipe --codex`). For `agy` it builds the bridge's own additive system-prompt appendix: how Desktop's
 * `mcp__<server>__<tool>` servers are reached through `call_mcp_tool`, the servers kept off, and the user's memory
 * files, never replacing `agy`'s cached base prompt. Desktop's `appendSystemPrompt` never reaches `agy` (doc 37
 * §10, decision 2); Codex still takes it as `developerInstructions`. It also supplies concise MCP
 * `instructions` for Desktop's in-app SDK servers when Desktop omits them. When to prefer each server is its `guide`
 * in the MCP share (`agy-mcp-share.json`), and the tools a share leaves undeclared are named here with the dispatcher
 * that reaches them.
 */

const MAX_LISTED_TOOLS = 8;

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

/**
 * The native system-prompt meta a new session is born with, from what `agy` advertised: the bridge's append with
 * the local skill index after it. A resume takes no append at all, index or otherwise: `agy` adds a resume's
 * append to what the session already holds, so the append the session was born with persists untouched and
 * sending any of it again would stack another copy onto it.
 */
function nativeNewSessionMetaOf(
  helloResult: JsonRecord,
  options: { readonly append: string | undefined; readonly skillIndex: string | undefined },
): {
  readonly hasNativeAppend: boolean;
  readonly newMeta: JsonRecord | undefined;
} {
  if (!supportsNativeSystemPromptAppend(helloResult)) {
    return { hasNativeAppend: false, newMeta: undefined };
  }
  const parts: string[] = [];
  if (options.append !== undefined && options.append.trim().length > 0) {
    parts.push(options.append);
  }
  if (options.skillIndex !== undefined) {
    parts.push(options.skillIndex);
  }
  return {
    hasNativeAppend: true,
    newMeta: antigravitySystemPromptMetaOf(parts.join("\n\n")),
  };
}

function guideOf(share: McpShare | undefined, serverName: string): string | undefined {
  return shareOfServer(share ?? BUILT_IN_SHARE, serverName).guide;
}

function serverSummaryLineOf(
  serverName: string,
  manifests: ReadonlyMap<string, SdkMcpManifest> | undefined,
  share: McpShare | undefined,
): string {
  const tools = toolNamesOf(manifests?.get(serverName)?.toolsListResult);
  if (tools.length === 0) {
    return `- \`${serverName}\``;
  }
  if (share !== undefined && !tools.includes(share.dispatcher)) {
    const server = shareOfServer(share, serverName, tools.length);
    const undeclared = tools.filter((tool) => !isEagerTool(server, tool));
    if (undeclared.length > 0) {
      return `- \`${serverName}\`: through \`${share.dispatcher}\`: ${undeclared.join(", ")}`;
    }
  }
  const shown = tools.slice(0, MAX_LISTED_TOOLS).join(", ");
  if (tools.length > MAX_LISTED_TOOLS) {
    return `- \`${serverName}\`: ${shown}, … (+${tools.length - MAX_LISTED_TOOLS} more)`;
  }
  return `- \`${serverName}\`: ${shown}`;
}

/** How a tool the share leaves undeclared, or one `agy` switched off past its budget, is called. */
function dispatchLineOf(share: McpShare | undefined): readonly string[] {
  if (share === undefined) {
    return [];
  }
  return [
    `- Tools listed \`through ${share.dispatcher}\` (or disabled by budget): call \`mcp_<server>_${share.dispatcher}\` directly (or \`call_mcp_tool\` with \`ServerName: "<server>"\`, \`ToolName: "${share.dispatcher}"\`) with \`{ tool: "<tool>", arguments: { ... } }\` — never pass a budget-disabled \`<tool>\` as \`ToolName\` to \`call_mcp_tool\`.`,
  ];
}

function sortedNamesOf(names: readonly string[]): readonly string[] {
  return [...new Set(names)].sort((left, right) => left.localeCompare(right));
}

function agyDesktopMcpGuideOf(
  sdkServerNames: readonly string[],
  manifests: ReadonlyMap<string, SdkMcpManifest> | undefined,
  share: McpShare | undefined,
): string {
  const ordered = sortedNamesOf(sdkServerNames);
  const lines: string[] = [
    "## Claude Desktop MCP Tools",
    'Connected Desktop in-app MCP servers — call declared tools directly as `mcp_<server>_<tool>` (or via `call_mcp_tool` with `ServerName: "<server>"`, `ToolName: "<tool>"`, `Arguments: { ... }`; check `<appDataDir>/mcp/<server>/instructions.md` when unsure).',
    ...dispatchLineOf(share),
    "- Keep built-in tools (`read_file`, `edit_file`, `write_file`, `run_command`, `search_web`, `invoke_subagent`) for files, shell, web, and in-session subagent work.",
    "- For cross-session messaging, use `splice-peers` (`list_peers`, `send_peer_message`, `peer_status`) when connected.",
    "",
    "Connected Desktop MCP servers:",
    ...ordered.map((name) => serverSummaryLineOf(name, manifests, share)),
  ];
  const hints: string[] = [];
  for (const name of ordered) {
    const guide = guideOf(share, name);
    if (guide !== undefined) {
      hints.push(`\`${name}\`: ${guide}`);
    }
  }
  if (hints.length > 0) {
    lines.push("", "When to prefer each server:", ...hints.map((hint) => `- ${hint}`));
  }
  return lines.join("\n");
}

/**
 * Builds the strictly-appended system prompt block for `agy acp` (never replacing `agy`'s base system prompt):
 * teaches `call_mcp_tool` mapping for connected Desktop SDK servers, names the servers kept off and appends the
 * user's memory files. Every line is the bridge's own or the user's; Desktop's `appendSystemPrompt` has no input here.
 */
function agySystemPromptAppendOf(options: {
  readonly sdkServerNames: readonly string[];
  readonly manifests?: ReadonlyMap<string, SdkMcpManifest> | undefined;
  readonly share?: McpShare | undefined;
  /** Servers Desktop configured that the share keeps from `agy`. */
  readonly offServerNames?: readonly string[] | undefined;
  /** Claude's memory files, as `acp-memory.policy.ts` gives them. */
  readonly memory?: string | undefined;
}): string | undefined {
  const sections: string[] = [];
  if (options.sdkServerNames.length > 0) {
    sections.push(agyDesktopMcpGuideOf(options.sdkServerNames, options.manifests, options.share));
  }
  const off = sortedNamesOf(options.offServerNames ?? []);
  if (off.length > 0) {
    sections.push(
      `## MCP Servers Not Given To You\nThese MCP servers are configured in Claude Desktop but kept out of this session to stay within your tool budget, so their tools cannot be called here: ${off.map((name) => `\`${name}\``).join(", ")}.`,
    );
  }
  if (options.memory !== undefined) {
    sections.push(options.memory);
  }
  if (sections.length === 0) {
    return undefined;
  }
  return sections.join("\n\n");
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

function synthesizedMcpInstructionsOf(
  serverName: string,
  toolsListResult: JsonRecord | undefined,
  share: McpShare | undefined,
): string {
  const known = guideOf(share, serverName);
  if (known !== undefined) {
    return known;
  }
  const tools = toolNamesOf(toolsListResult);
  if (tools.length > 0) {
    const sample = tools.slice(0, MAX_LISTED_TOOLS).join(", ");
    return `Claude Desktop MCP server \`${serverName}\` (tools: ${sample}). Read each tool's schema file before calling via \`call_mcp_tool\`.`;
  }
  return `Claude Desktop MCP server \`${serverName}\`. Read each tool's schema file before calling via \`call_mcp_tool\`.`;
}

function dispatchNoteOf(
  serverName: string,
  toolsListResult: JsonRecord | undefined,
  share: McpShare | undefined,
): string | undefined {
  if (share === undefined) {
    return undefined;
  }
  const tools = toolNamesOf(toolsListResult);
  if (tools.includes(share.dispatcher)) {
    return undefined;
  }
  const server = shareOfServer(share, serverName, tools.length);
  const undeclared = tools.filter((tool) => !isEagerTool(server, tool));
  if (undeclared.length === 0) {
    return undefined;
  }
  return `Not declared to you, to keep within your tool budget, and called through \`${share.dispatcher}\` with \`{ tool: "<tool>", arguments: { ... } }\`: ${undeclared.join(", ")}.`;
}

/** Ensures an MCP `initialize` result carries non-empty `instructions` plus full tool/parameter reference notes. */
function withMcpServerInstructions(
  serverName: string,
  initializeResult: JsonRecord,
  toolsListResult?: JsonRecord,
  more?: { readonly extraNote?: string | undefined; readonly share?: McpShare | undefined },
): JsonRecord {
  const extraNote = more?.extraNote;
  const share = more?.share;
  const existing = stringField(initializeResult, "instructions")?.trim();
  const hasExisting = existing !== undefined && existing.length > 0;
  const reference = mcpToolReferenceForInstructions(toolsListResult);
  const trimmedExtra = extraNote?.trim();
  const hasExtra = trimmedExtra !== undefined && trimmedExtra.length > 0;
  if (hasExisting && reference === undefined && !hasExtra) {
    return initializeResult;
  }
  let base = synthesizedMcpInstructionsOf(serverName, toolsListResult, share);
  if (hasExisting) {
    base = existing;
  }
  const parts: string[] = [base];
  const dispatchNote = dispatchNoteOf(serverName, toolsListResult, share);
  if (dispatchNote !== undefined) {
    parts.push(dispatchNote);
  }
  if (reference !== undefined) {
    parts.push(reference);
  }
  if (hasExtra) {
    parts.push(trimmedExtra);
  }
  return { ...initializeResult, instructions: parts.join("\n\n") };
}

export {
  agySystemPromptAppendOf,
  antigravitySystemPromptMetaOf,
  codexDeveloperInstructionsOf,
  desktopGuidanceOf,
  nativeNewSessionMetaOf,
  supportsNativeSystemPromptAppend,
  withMcpServerInstructions,
};
