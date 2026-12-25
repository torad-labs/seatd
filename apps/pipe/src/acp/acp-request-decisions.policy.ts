import { TRANSLATOR_DRAIN } from "../translator-drain.policy.ts";
import type { JsonRecord } from "./acp.types.ts";
import type { DesktopRequest } from "./acp-desktop-request-names.policy.ts";
import { namingEvery, readerOf } from "./acp-every-name.policy.ts";
import { stringField } from "./acp-json.policy.ts";

/*
 * What an `agy` session does with each control request it can be sent: every one Desktop can send
 * (`acp-desktop-request-names.policy.ts`) and the launcher's drain. The table's rows must name every member of that
 * union (`namingEvery`), so a name without a decision does not compile; there is no default and no "anything else",
 * and `acp-request-decisions.policy.test.ts` holds the names to Desktop's own.
 *
 * - `served`: the session does what the request asks. Its route says when:
 *   - `at-once`: answered as soon as it is read, in any state (`AT_ONCE`, `acp-session-immediate.service.ts`);
 *   - `once-initialized`: at once once the session has answered `initialize`, from the queue before that;
 *   - `with-agy`: at once while an `agy` is open, mid-turn included, since `agy` takes it from its next model call;
 *     from the queue while none is;
 *   - `in-queue`: from the queue, in its turn (`FROM_QUEUE`, `acp-session-controls.service.ts`);
 *   - `drain`: held for the launcher until the queue has run (`acp-action-drain.service.ts`).
 *   `shouldKeepOrder` says whether a message Desktop sent after it, while it is still queued, keeps its place behind it.
 *   Only a change the person made before writing the message, which the message is written for, does: model, effort,
 *   MCP servers and permission mode. Anything else that waits holds no message out of a running turn.
 * - `not-on-agy`: `agy` offers no way to do it. Refused at once with `unsupported_request` and the reason, as Claude Code
 *   refuses a request it does not serve, so Desktop never takes an empty success for data or an action.
 * - `nothing-to-do`: its native effect does not exist on `agy` (telemetry, Claude's read-before-edit state, prompt
 *   suggestions). Answered done at once.
 * A line naming a request in none of these is broken input: refused at once, like any malformed line, and never queued.
 *
 * These decisions stay in code rather than in the reloadable profile data: each says which of the translator's own
 * handlers runs, and a profile cannot add a handler. Making a refusal or a no-op reloadable would let configuration
 * hide a request the code serves, and would take the table out of the compiler's and the tests' reach.
 */

type Route = "at-once" | "once-initialized" | "with-agy" | "in-queue" | "drain";
type RequestName = DesktopRequest | typeof TRANSLATOR_DRAIN;

interface Served<R extends Route> {
  readonly kind: "served";
  readonly route: R;
  readonly shouldKeepOrder: boolean;
}
interface NotOnAgy {
  readonly kind: "not-on-agy";
  readonly reason: string;
}
interface NothingToDo {
  readonly kind: "nothing-to-do";
  readonly why: string;
}
type Decision = Served<Route> | NotOnAgy | NothingToDo;

const decisionRows = namingEvery<RequestName, Decision>();

const KEEPS_ORDER = true;
const ANY_ORDER = false;

function served<R extends Route>(route: R, shouldKeepOrder: boolean): Served<R> {
  return { kind: "served", route, shouldKeepOrder };
}

function refuse(reason: string): NotOnAgy {
  return { kind: "not-on-agy", reason };
}

function done(why: string): NothingToDo {
  return { kind: "nothing-to-do", why };
}

const NO_REMOTE_CONTROL = "this session does not take part in Remote Control";
const NO_CLAUDE_SIGN_IN = "agy signs in to its own account, not to Claude";
const NO_MCP_SIGN_IN = "agy signs in to its own MCP servers";
const NO_CHROME = "agy does not drive Claude in Chrome";
const NO_BROWSER_HOST = "this session does not use Desktop's Browser";
const NO_TOOL_HOST = "this session runs no tool host for Desktop";
const NO_PEER_HOLD = "this session does not serve Desktop's holding of messages between sessions";
const NO_PLUGINS = "agy does not load Claude Code's plugins";
const NO_SPEND_TAGS = "agy does not tag its usage with Claude Code's spend tags";
const NO_UI_SURFACE = "agy has no UI surface for Desktop to draw or drive";

const DECISION_ROWS = decisionRows([
  ["initialize", served("in-queue", ANY_ORDER)],
  ["rename_session", served("in-queue", ANY_ORDER)],
  ["get_context_usage", served("once-initialized", ANY_ORDER)],
  ["mcp_status", served("once-initialized", ANY_ORDER)],
  ["mcp_read_resource", served("once-initialized", ANY_ORDER)],
  ["set_model", served("with-agy", KEEPS_ORDER)],
  ["apply_flag_settings", served("with-agy", KEEPS_ORDER)],
  ["mcp_set_servers", served("with-agy", KEEPS_ORDER)],
  ["mcp_reconnect", served("with-agy", KEEPS_ORDER)],
  ["get_settings", served("with-agy", ANY_ORDER)],
  ["list_permission_rules", served("with-agy", ANY_ORDER)],
  ["set_permission_mode", served("at-once", KEEPS_ORDER)],
  ["interrupt", served("at-once", ANY_ORDER)],
  ["cancel_async_message", served("at-once", ANY_ORDER)],
  ["update_queued_message", served("at-once", ANY_ORDER)],
  ["stop_task", served("at-once", ANY_ORDER)],
  ["background_tasks", served("at-once", ANY_ORDER)],
  ["get_hooks_listing", served("at-once", ANY_ORDER)],
  ["reload_skills", served("at-once", ANY_ORDER)],
  ["rewind_files", served("at-once", ANY_ORDER)],
  ["get_binary_version", served("at-once", ANY_ORDER)],
  ["get_usage", served("at-once", ANY_ORDER)],
  ["host_sleep_notice", served("at-once", ANY_ORDER)],
  ["set_message_waiting", served("at-once", ANY_ORDER)],
  [TRANSLATOR_DRAIN, served("drain", ANY_ORDER)],

  ["end_session", done("the session ends when Desktop closes its input")],
  ["seed_read_state", done("agy keeps no read-before-edit record to seed")],
  ["prompt_draft_activity", done("agy has no prompt suggestions to pause for a draft")],
  ["set_prompt_suggestions_paused", done("agy makes no prompt suggestions")],
  ["set_chrome_browser_hints", done("agy does not drive Claude in Chrome")],
  ["message_rated", done("telemetry")],
  ["submit_feedback", done("telemetry")],
  ["submit_survey_feedback", done("telemetry")],

  ["add_directory", refuse("agy's working folders are fixed for the session")],
  ["set_cwd", refuse("agy's working folder is fixed for the session")],
  ["rewind_conversation", refuse("agy cannot drop messages from its own conversation")],
  ["fork_conversation", refuse("agy cannot copy its conversation into a new session")],
  ["export_conversation", refuse("the conversation is Desktop's own transcript file")],
  ["side_question", refuse("agy has no way to answer a question outside its conversation")],
  ["generate_session_title", refuse("agy offers no title generation; rename the session instead")],
  [
    "set_max_thinking_tokens",
    refuse("agy sets thinking by level, not by a token budget; set the effort instead"),
  ],
  ["update_settings", refuse("agy does not read Claude Code's settings files")],
  [
    "set_mcp_permission_mode_override",
    refuse("the session's permission mode is one for all its MCP servers"),
  ],
  ["set_hook_idle", refuse("this session calls no hooks of Desktop's own")],
  ["reload_plugins", refuse(NO_PLUGINS)],
  ["set_account_disabled_plugins", refuse(NO_PLUGINS)],
  ["reload_output_styles", refuse("agy does not apply Claude Code's output styles")],
  ["mcp_toggle", refuse("agy keeps the MCP servers it was given for the session")],
  ["mcp_message", refuse("agy is given only the replies to calls it made, not what Desktop's servers start")],
  ["mcp_call", refuse("Desktop cannot call agy's MCP tools through this session")],
  ["mcp_app_servers", refuse("this session has no offline MCP app catalog")],
  ["mcp_authenticate", refuse(NO_MCP_SIGN_IN)],
  ["mcp_clear_auth", refuse(NO_MCP_SIGN_IN)],
  ["mcp_oauth_callback_url", refuse(NO_MCP_SIGN_IN)],
  ["channel_enable", refuse("agy does not receive channel messages from MCP servers")],
  ["claude_authenticate", refuse(NO_CLAUDE_SIGN_IN)],
  ["claude_oauth_callback", refuse(NO_CLAUDE_SIGN_IN)],
  ["claude_oauth_wait_for_completion", refuse(NO_CLAUDE_SIGN_IN)],
  ["start_shell_task", refuse("this session does not start shell tasks for Desktop")],
  ["get_task_output", refuse("agy keeps a task's output in its own log")],
  ["send_task_message", refuse("agy's background tasks take no messages")],
  ["read_file", refuse("this session does not serve Desktop's file viewer")],
  ["list_directory", refuse("this session does not serve Desktop's file browser")],
  ["get_workspace_diff", refuse("this session does not compute the workspace diff for Desktop")],
  ["file_suggestions", refuse("agy offers no file suggestions for Desktop's prompt box")],
  ["prefetch_attachments", refuse("this session does not prefetch attachments for Desktop")],
  ["get_plan", refuse("agy keeps no Claude Code plan file")],
  ["get_status", refuse("agy reports no Claude Code status")],
  ["get_memory_dialog", refuse("agy keeps no Claude Code memory files")],
  ["get_sandbox_dialog", refuse("agy does not run Claude Code's sandbox")],
  [
    "get_skills_dialog",
    refuse("agy has no skills dialog; reload_skills lists the skills this session offers"),
  ],
  ["get_chrome_browsers", refuse(NO_CHROME)],
  ["get_chrome_dialog", refuse(NO_CHROME)],
  ["select_chrome_browser", refuse(NO_CHROME)],
  ["offer_browser_host", refuse(NO_BROWSER_HOST)],
  ["detach_browser_host", refuse(NO_BROWSER_HOST)],
  ["detach_tool_host", refuse(NO_TOOL_HOST)],
  ["remote_tools_announce", refuse(NO_TOOL_HOST)],
  ["remote_control", refuse(NO_REMOTE_CONTROL)],
  ["ask_remote_control_permission", refuse(NO_REMOTE_CONTROL)],
  ["set_host_prompt_open", refuse(NO_REMOTE_CONTROL)],
  ["claim_session", refuse("this session cannot be handed to another host")],
  ["set_peer_delivery", refuse(NO_PEER_HOLD)],
  ["decide_held_peer_message", refuse(NO_PEER_HOLD)],
  ["get_spend_tags", refuse(NO_SPEND_TAGS)],
  ["set_spend_tags", refuse(NO_SPEND_TAGS)],
  ["ultrareview_launch", refuse("agy cannot launch an ultrareview")],
  ["ui_attach", refuse(NO_UI_SURFACE)],
  ["ui_client_fault", refuse(NO_UI_SURFACE)],
  ["ui_client_module", refuse(NO_UI_SURFACE)],
  ["ui_client_press", refuse(NO_UI_SURFACE)],
  ["ui_close", refuse(NO_UI_SURFACE)],
  ["ui_detach", refuse(NO_UI_SURFACE)],
  ["ui_focus", refuse(NO_UI_SURFACE)],
  ["ui_input", refuse(NO_UI_SURFACE)],
  ["ui_message", refuse(NO_UI_SURFACE)],
  ["ui_pane_focus", refuse(NO_UI_SURFACE)],
  ["ui_pane_show", refuse(NO_UI_SURFACE)],
  ["ui_panes", refuse(NO_UI_SURFACE)],
  ["ui_press", refuse(NO_UI_SURFACE)],
  ["ui_prompt_edit", refuse(NO_UI_SURFACE)],
  ["ui_render", refuse(NO_UI_SURFACE)],
  ["ui_scroll", refuse(NO_UI_SURFACE)],
  ["ui_select", refuse(NO_UI_SURFACE)],
]);

type DecisionRow = (typeof DECISION_ROWS)[number];
type ServedOn<R extends Route> = Extract<DecisionRow, readonly [RequestName, Served<R>]>[0];
type QueuedRequest = ServedOn<"once-initialized" | "with-agy" | "in-queue">;
type Unserved = NotOnAgy | NothingToDo;
type UnservedRow = Extract<DecisionRow, readonly [RequestName, Unserved]>;
type UnservedRequest = UnservedRow[0];

/*
 * Desktop reads which features a program offers from the `capabilities` it lists in its `initialize` answer and in
 * each `system/init` frame, and keeps every one it has read for as long as that program runs: its record for a
 * launched process only grows. A session that began on Claude Code and switched to `agy` in the same process keeps
 * Claude Code's features in Desktop's eyes, which is how Desktop came to send Send now as `update_queued_message`
 * to an `agy` session. So the translator lists exactly the features it serves, each with the requests it serves for
 * it, and `acp-request-decisions.policy.test.ts` holds each to Desktop's recorded feature names.
 */
const SHARED_FEATURES: readonly (readonly [string, readonly ServedOn<Route>[]])[] = [
  ["update_queued_message_v1", ["update_queued_message"]],
];
const SHARED_FEATURE_NAMES = SHARED_FEATURES.map(([feature]) => feature);
const DECLARED_FEATURES: typeof SHARED_FEATURES = [
  ...SHARED_FEATURES,
  ["mcp_read_resource_v1", ["mcp_read_resource"]],
  ["mcp_tool_ui_meta_v1", ["mcp_status"]],
];

function isUnservedRow(row: DecisionRow): row is UnservedRow {
  return row[1].kind !== "served";
}

const REQUEST_NAMES: ReadonlySet<string> = new Set(DECISION_ROWS.map(([name]) => name));
const REQUEST_DECISIONS = readerOf<RequestName, Decision>(DECISION_ROWS);
const UNSERVED = readerOf<UnservedRequest, Unserved>(DECISION_ROWS.filter(isUnservedRow));

/** What the table answers to a request it does not serve. */
function unservedAnswerOf(name: UnservedRequest): Unserved {
  return UNSERVED(name);
}

function isRequestName(name: string): name is RequestName {
  return REQUEST_NAMES.has(name);
}

/** The request `request` names, when it is one this table decides. */
function requestNameOf(request: JsonRecord): RequestName | undefined {
  const subtype = stringField(request, "subtype");
  if (subtype === undefined || !isRequestName(subtype)) {
    return undefined;
  }
  return subtype;
}

function decisionOf(name: RequestName): Decision {
  return REQUEST_DECISIONS(name);
}

function isServedOn<R extends Route>(name: RequestName, route: R): name is ServedOn<R> {
  const decision = decisionOf(name);
  return decision.kind === "served" && decision.route === route;
}

/**
 * Whether a request served from the queue is served at once while an `agy` is open, mid-turn included, instead of in
 * its turn: what the queue's head waits on in a running turn (`canServeNow`, `releaseReadyHead`) and what Send now
 * reads to know whether a mode change behind it begins before that turn ends (`acp-send-now.service.ts`).
 */
function isServedWhileAgyOpen(name: RequestName): boolean {
  return isServedOn(name, "once-initialized") || isServedOn(name, "with-agy");
}

function isQueued(name: RequestName): name is QueuedRequest {
  return isServedWhileAgyOpen(name) || isServedOn(name, "in-queue");
}

/** Whether a queued request keeps the messages Desktop sent after it behind it. */
function keepsOrderWithMessages(request: JsonRecord): boolean {
  const name = requestNameOf(request);
  if (name === undefined) {
    return false;
  }
  const decision = decisionOf(name);
  return decision.kind === "served" && decision.shouldKeepOrder;
}

/** The changes of model or effort, sent to `agy` one behind another (`configureSession`). */
const SETTINGS_CHANGES: ReadonlySet<string> = new Set(["set_model", "apply_flag_settings"]);

/**
 * Whether a request is a change of model or effort the messages sent after it are written for: one that reaches `agy`
 * only once the change before it was answered, so it keeps its place ahead of them until `agy` was sent it.
 */
function isSettingsChange(request: JsonRecord): boolean {
  return keepsOrderWithMessages(request) && SETTINGS_CHANGES.has(requestNameOf(request) ?? "");
}

const DECLARED_FEATURE_NAMES: readonly string[] = DECLARED_FEATURES.map(([feature]) => feature);
const NOTHING_TO_DO: ReadonlySet<string> = new Set(
  DECISION_ROWS.filter(([, decision]) => decision.kind === "nothing-to-do").map(([name]) => name),
);

export type { QueuedRequest, RequestName, ServedOn, UnservedRequest };
export {
  DECISION_ROWS,
  DECLARED_FEATURE_NAMES,
  DECLARED_FEATURES,
  decisionOf,
  isQueued,
  isServedOn,
  isServedWhileAgyOpen,
  isSettingsChange,
  keepsOrderWithMessages,
  NOTHING_TO_DO,
  requestNameOf,
  SHARED_FEATURE_NAMES,
  SHARED_FEATURES,
  unservedAnswerOf,
};
