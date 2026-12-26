import type { JsonRecord } from "./acp.types.ts";
import { isJsonRecord, recordField, stringField } from "./acp-json.policy.ts";

/*
 * Pure capability-tier classifier for Desktop `control_request` conformance suites (`acp` and `codex`),
 * distinguishing `supported`, partial (`rewind_files`), `noop`, `unsupported_request` and, for a runner that names
 * every request Desktop sends (`known`), `broken_line` responses from unexpected replies without placing `expect()`
 * calls inside helpers or branches.
 */

type ExpectedSubtypeTier = "supported" | "rewind_files" | "noop" | "unsupported_request" | "broken_line";
type SubtypeTier = ExpectedSubtypeTier | "unexpected";

interface RunnerTierSets {
  readonly supported: ReadonlySet<string>;
  readonly noop: ReadonlySet<string>;
  /** Every request Desktop sends, for a runner that refuses any other name as a broken line. */
  readonly known?: ReadonlySet<string>;
}

/** What a runner that names every Desktop request says to a line naming none: a plain error, never queued. */
const BROKEN_LINE_TEXT = "names no request Claude Desktop sends";

function expectedSubtypeTierOf(subtype: string, tiers: RunnerTierSets): ExpectedSubtypeTier {
  if (tiers.known !== undefined && !tiers.known.has(subtype)) {
    return "broken_line";
  }
  if (tiers.supported.has(subtype)) {
    return "supported";
  }
  if (subtype === "rewind_files") {
    return "rewind_files";
  }
  if (tiers.noop.has(subtype)) {
    return "noop";
  }
  return "unsupported_request";
}

/** The field of an answer that must hold text, for the requests answered with one. */
const TEXT_ANSWERS: ReadonlyMap<string, string> = new Map([
  ["get_task_output", "output"],
  ["export_conversation", "text"],
  ["side_question", "response"],
  ["generate_session_title", "title"],
]);

/** The field of an answer that must hold a list. */
const LIST_ANSWERS: ReadonlyMap<string, string> = new Map([
  ["get_memory_dialog", "files"],
  ["mcp_read_resource", "contents"],
  ["mcp_status", "mcpServers"],
  ["mcp_set_servers", "added"],
  ["get_context_usage", "categories"],
  ["reload_skills", "skills"],
  ["get_skills_dialog", "skills"],
]);

function hasExpectedShape(subtype: string, body: JsonRecord): boolean {
  const text = TEXT_ANSWERS.get(subtype);
  if (text !== undefined) {
    return typeof body[text] === "string";
  }
  const list = LIST_ANSWERS.get(subtype);
  if (list !== undefined) {
    return Array.isArray(body[list]);
  }
  if (subtype === "initialize") {
    return Array.isArray(body.models) && typeof body.claude_code_version === "string";
  }
  if (subtype === "get_usage") {
    return isJsonRecord(body.session);
  }
  if (subtype === "get_task_output") {
    return typeof body.output === "string";
  }
  if (subtype === "background_tasks") {
    return body.backgrounded === false;
  }
  if (subtype === "get_binary_version") {
    return typeof body.version === "string" && body.version.length > 0;
  }
  if (subtype === "cancel_async_message") {
    return body.cancelled === false;
  }
  if (subtype === "update_queued_message") {
    return body.outcome === "too_late";
  }
  return true;
}

function actualSuccessTierOf(
  subtype: string,
  body: JsonRecord | undefined,
  tiers: RunnerTierSets,
): "supported" | "rewind_files" | "noop" | "unexpected" {
  if (subtype === "rewind_files" && body?.canRewind === false && typeof body.error === "string") {
    return "rewind_files";
  }
  if (tiers.noop.has(subtype) && body !== undefined && Object.keys(body).length === 0) {
    return "noop";
  }
  if (tiers.supported.has(subtype) && body !== undefined && hasExpectedShape(subtype, body)) {
    return "supported";
  }
  return "unexpected";
}

function actualSubtypeTierOf(
  subtype: string,
  reply: JsonRecord | undefined,
  tiers: RunnerTierSets,
): SubtypeTier {
  const inner = recordField(reply, "response");
  const outcome = stringField(inner, "subtype");
  if (outcome === "success") {
    return actualSuccessTierOf(subtype, recordField(inner, "response"), tiers);
  }
  if (outcome !== "error") {
    return "unexpected";
  }
  const errorText = stringField(inner, "error") ?? "";
  const errorCode = stringField(inner, "error_code");
  // The sweep asks without a server or URI. A served read must reject it before contacting any server.
  if (
    subtype === "mcp_read_resource" &&
    tiers.supported.has(subtype) &&
    errorText === "Missing MCP app server or URI"
  ) {
    return "supported";
  }
  if (errorCode === "unsupported_request" && errorText.includes(subtype)) {
    return "unsupported_request";
  }
  if (errorCode === undefined && errorText.includes(subtype) && errorText.includes(BROKEN_LINE_TEXT)) {
    return "broken_line";
  }
  return "unexpected";
}

const REQUIRED_INIT_CAPABILITIES = [
  "commands",
  "agents",
  "output_style",
  "available_output_styles",
  "models",
  "account",
  "pid",
  "claude_code_version",
  "pending_permission_requests",
  "pending_user_dialog_requests",
  "pending_elicitation_requests",
  "session_state",
  "mcp_servers_applied",
] as const;

const EXPECTED_MILESTONES: readonly string[] = [
  "system/init",
  "control_response:req-init:success",
  "system/session_state_changed:running",
  "system/session_state_changed:requires_action",
  "control_request:can_use_tool",
  "system/session_state_changed:running",
  "control_request:mcp_message",
  "result:success",
  "system/session_state_changed:idle",
  "control_response:req-model-1:success",
  "system/session_state_changed:running",
  "control_response:req-int-1:success",
  "result:error_during_execution",
  "system/session_state_changed:idle",
];

export type { ExpectedSubtypeTier, RunnerTierSets, SubtypeTier };
export { actualSubtypeTierOf, EXPECTED_MILESTONES, expectedSubtypeTierOf, REQUIRED_INIT_CAPABILITIES };
