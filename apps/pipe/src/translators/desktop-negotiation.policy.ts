import { arrayField, isJsonRecord, stringField } from "../acp/acp-json.policy.ts";
import type { JsonRecord } from "../acp/acp-json.types.ts";
import type { Command, RegisteredReview } from "../stream/operation.types.ts";

type Opening = Extract<Command, { kind: "open" }>;
const serverPrefix = "sdkMcpServer";
const sdkConfigs = `${serverPrefix}Configs`;
const search = "webSearch";
const searchExemptions = `${search}IsolationExempt`;
const searchServers = `${searchExemptions}McpServers`;
const nested = "forwardNestedSubagent";
const forwardCalls = `${nested}ToolCalls`;
const postTool = "PostToolUse";
const autoModePrefix = "askWhenAuto";
const autoModeCheck = `${autoModePrefix}ModeCannotCheck`;
const metadata = new Set([
  "additionalDirectories",
  "agentProgressSummaries",
  "agentSdkVersion",
  "agents",
  "appendSubagentSystemPrompt",
  "appendSystemPrompt",
  autoModeCheck,
  "codeRunningMcpTools",
  "disallowedTools",
  "excludeDynamicSections",
  forwardCalls,
  "forwardSubagentText",
  "hooks",
  "jsonSchema",
  "keepsBypassHeld",
  "managedSettings",
  "mcpServers",
  "offersBypassSwitchBack",
  "perTaskStopAffordance",
  "planModeInstructions",
  "plugins",
  "promptSuggestions",
  "rapidFollowupPreempt",
  sdkConfigs,
  "sdkMcpServerManifests",
  "sdkMcpServers",
  "settings",
  "skills",
  "supportedDialogKinds",
  "systemPrompt",
  "systemPromptSnapshot",
  "title",
  "toolAliases",
  searchServers,
  "workspaceTrust",
]);
const supportedHooks = new Set(["PreToolUse", "UserPromptSubmit"]);
const advisory = new Set([
  "PermissionDenied",
  "Stop",
  "PostToolUse",
  `${postTool}Failure`,
  "SubagentStop",
  "PostToolBatch",
  "SessionStart",
]);

interface Registration {
  reviews: RegisteredReview[];
  prompts: string[];
  omitted: string[];
}
function isCarriedRootKey(key: string): boolean {
  return [
    "subtype",
    "hooks",
    "settings",
    "managedSettings",
    "additionalDirectories",
    "mcpServers",
    "sdkMcpServers",
    "sdkMcpServerManifests",
    sdkConfigs,
    "forwardSubagentText",
    "agentSdkVersion",
    "appendSystemPrompt",
    "systemPrompt",
    "systemPromptSnapshot",
  ].includes(key);
}
function hasValidMetadataShape(key: string, value: unknown): boolean {
  if (["toolAliases", "codeRunningMcpTools"].includes(key)) {
    return isJsonRecord(value);
  }
  if ([searchServers, "supportedDialogKinds", "plugins"].includes(key)) {
    return Array.isArray(value);
  }
  if (["perTaskStopAffordance", "rapidFollowupPreempt", forwardCalls, "promptSuggestions"].includes(key)) {
    return typeof value === "boolean";
  }
  return true;
}
function optionalFields(request: JsonRecord): string[] | undefined {
  const omitted: string[] = [];
  for (const [key, value] of Object.entries(request)) {
    if (!hasValidMetadataShape(key, value)) {
      return;
    }
    if (key === "systemPrompt" && isJsonRecord(value)) {
      omitted.push("systemPrompt");
    } else if (metadata.has(key) && !isCarriedRootKey(key) && value !== false && value !== null) {
      omitted.push(key);
    }
  }
  return omitted;
}
function validSpec(spec: unknown): boolean {
  if (!isJsonRecord(spec)) {
    return false;
  }
  return Object.entries(spec).every(
    ([key, value]) =>
      (key === "dataFlowServer" && isJsonRecord(value)) ||
      ((key === "tools" || key === "remoteControlMetaKeys") && Array.isArray(value)),
  );
}
function validServers(request: JsonRecord): boolean {
  const names = arrayField(request, "sdkMcpServers");
  const configs = request.sdkMcpServerConfigs;
  return (
    configs === undefined ||
    (isJsonRecord(configs) &&
      Object.entries(configs).every(([name, spec]) => names.includes(name) && validSpec(spec)))
  );
}
const allowedKeys = new Set(["hookCallbackIds", "matcher", "onFailure", "replacedByFrame", "timeout"]);
function validMatcher(matcher: string): boolean {
  if (matcher === "*") {
    return true;
  }
  try {
    return new RegExp(matcher, "u").source.length > 0;
  } catch (error: unknown) {
    if (!(error instanceof SyntaxError)) {
      throw error;
    }
    return false;
  }
}
function addEntry(result: Registration, name: string, entry: unknown): boolean {
  if (!isJsonRecord(entry) || Object.keys(entry).some((k) => !allowedKeys.has(k))) {
    return false;
  }
  const ids = arrayField(entry, "hookCallbackIds");
  if (ids.length === 0 || (entry.matcher !== undefined && typeof entry.matcher !== "string")) {
    return false;
  }
  if (entry.onFailure === "block" && !supportedHooks.has(name)) {
    return false;
  }
  const matcher = stringField(entry, "matcher") ?? "*";
  if (name === "PreToolUse" && !validMatcher(matcher)) {
    return false;
  }
  return addCallbacks(result, ids, { name, matcher });
}
function addCallbacks(
  result: Registration,
  ids: readonly unknown[],
  { name, matcher }: { name: string; matcher: string },
): boolean {
  for (const callback of ids) {
    if (typeof callback !== "string" || callback === "") {
      return false;
    }
    if (name === "PreToolUse") {
      result.reviews.push({ matcher, callback });
    }
    if (name === "UserPromptSubmit") {
      result.prompts.push(callback);
    }
  }
  return true;
}

/** Additional options observed on the installed Code tab. A requested feature is
 * not negotiated merely by being present. Never execute SDK config as a local server. */
function validDesktop(request: JsonRecord): boolean {
  return (
    typeof request.agentSdkVersion === "string" &&
    request.agentSdkVersion.length > 0 &&
    request.systemPromptSnapshot === true &&
    Array.isArray(request.sdkMcpServers)
  );
}
function instructionsOf(request: JsonRecord): string | undefined {
  if (request.appendSystemPrompt !== undefined && typeof request.appendSystemPrompt !== "string") {
    return undefined;
  }
  if (
    request.systemPrompt !== undefined &&
    typeof request.systemPrompt !== "string" &&
    !isJsonRecord(request.systemPrompt)
  ) {
    return undefined;
  }
  const parts: string[] = [];
  if (typeof request.systemPrompt === "string" && request.systemPrompt.length > 0) {
    parts.push(request.systemPrompt);
  }
  if (typeof request.appendSystemPrompt === "string" && request.appendSystemPrompt.length > 0) {
    parts.push(request.appendSystemPrompt);
  }
  if (
    parts.length === 0 &&
    typeof request.appendSystemPrompt !== "string" &&
    request.systemPrompt === undefined
  ) {
    return undefined;
  }
  return parts.join("\n\n");
}
function desktopOptions(request: JsonRecord): Opening["desktop"] | undefined {
  const instructions = instructionsOf(request);
  if (!(validDesktop(request) && isJsonRecord(request.hooks)) || instructions === undefined) {
    return;
  }
  const omitted = optionalFields(request);
  if (!(omitted && validServers(request))) {
    return;
  }
  const registration: Registration = { reviews: [], prompts: [], omitted };
  for (const [name, group] of Object.entries(request.hooks)) {
    if (!Array.isArray(group)) {
      return;
    }
    if (advisory.has(name) || !supportedHooks.has(name)) {
      omitted.push(`hooks.${name}`);
    } else if (!group.every((entry) => addEntry(registration, name, entry))) {
      return;
    }
  }
  return { instructions, ...registration };
}

export { desktopOptions, metadata, sdkConfigs };
