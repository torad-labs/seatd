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
const metadata = new Set([
  "appendSystemPrompt",
  "systemPromptSnapshot",
  "toolAliases",
  "codeRunningMcpTools",
  searchServers,
  "supportedDialogKinds",
  "perTaskStopAffordance",
  "rapidFollowupPreempt",
  forwardCalls,
  "agentSdkVersion",
  "plugins",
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
function optionalFields(request: JsonRecord): string[] | undefined {
  const omitted: string[] = [];
  for (const [key, value] of Object.entries(request)) {
    if (["toolAliases", "codeRunningMcpTools"].includes(key) && !isJsonRecord(value)) {
      return;
    }
    if ([searchServers, "supportedDialogKinds", "plugins"].includes(key) && !Array.isArray(value)) {
      return;
    }
    if (
      ["perTaskStopAffordance", "rapidFollowupPreempt", forwardCalls, "promptSuggestions"].includes(key) &&
      typeof value !== "boolean"
    ) {
      return;
    }
    if (
      (metadata.has(key) || key === "promptSuggestions") &&
      !["agentSdkVersion", "appendSystemPrompt", "systemPromptSnapshot"].includes(key)
    ) {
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
function isGroup(name: string, group: unknown): group is unknown[] {
  return Array.isArray(group) && (supportedHooks.has(name) || advisory.has(name));
}
function validDesktop(request: JsonRecord): boolean {
  return (
    request.agentSdkVersion === "0.3.358" &&
    request.systemPromptSnapshot === true &&
    Array.isArray(request.sdkMcpServers)
  );
}
function desktopOptions(request: JsonRecord): Opening["desktop"] | undefined {
  if (
    !(validDesktop(request) && isJsonRecord(request.hooks)) ||
    typeof request.appendSystemPrompt !== "string"
  ) {
    return;
  }
  const omitted = optionalFields(request);
  if (!(omitted && validServers(request))) {
    return;
  }
  const registration: Registration = { reviews: [], prompts: [], omitted };
  for (const [name, group] of Object.entries(request.hooks)) {
    if (!isGroup(name, group)) {
      return;
    }
    if (advisory.has(name)) {
      omitted.push(`hooks.${name}`);
    }
    if (!group.every((entry) => addEntry(registration, name, entry))) {
      return;
    }
  }
  return { instructions: request.appendSystemPrompt, ...registration };
}

export { desktopOptions, metadata, sdkConfigs };
