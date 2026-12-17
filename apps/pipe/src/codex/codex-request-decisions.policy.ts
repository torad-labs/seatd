import type { JsonRecord } from "../acp/acp.types.ts";
import { controlOk } from "../acp/acp-control-frames.policy.ts";
import { unsupportedReplyOf } from "../acp/acp-desktop-commands.policy.ts";
import type { DesktopRequest } from "../acp/acp-desktop-request-names.policy.ts";
import { namingEvery, readerOf } from "../acp/acp-every-name.policy.ts";
import { stringField } from "../acp/acp-json.policy.ts";
import { TRANSLATOR_DRAIN } from "../translator-drain.policy.ts";

/*
 * What a Codex session does with each control request it can be sent: every one Desktop can send
 * (`acp-desktop-request-names.policy.ts`, the same names the `agy` table decides) and the launcher's drain. The rows
 * must name every member of that union (`namingEvery`), so a name Desktop gains does not compile until this table and
 * the `agy` one both decide it. There is no default and no "anything else".
 *
 * - `served`: the session does what the request asks. Its route says when:
 *   - `at-once`: answered as soon as it is read, in any state, mid-turn included;
 *   - `once-initialized`: at once once `initialize` is answered and no request of this route still waits from before
 *     then; until that, in the queue behind `initialize`, so it applies to the session `initialize` opens;
 *   - `in-queue`: from the queue, in its turn;
 *   - `drain`: held for the launcher until the queue has run (`acp-action-drain.service.ts`).
 *   Codex's queue keeps Desktop's order, so a request in it holds the messages Desktop sent after it until the
 *   request is answered, and no longer: answered, refused, or failed (the queue answers a handler that throws with the
 *   error). Only `initialize`, `rename_session`, and a `once-initialized` request sent before `initialize` was answered
 *   are ever in it. A request served at once holds nothing.
 * - `not-on-codex`: this session offers no way to do it. Refused at once with `unsupported_request` and the reason, as
 *   Claude Code refuses a request it does not serve, so Desktop never takes an empty success for data or an action.
 * - `nothing-to-do`: its native effect has no counterpart on Codex. Answered done at once.
 * A line naming a request in none of these is broken input: refused at once, and never queued.
 */

type Route = "at-once" | "once-initialized" | "in-queue" | "drain";
type CodexRequestName = DesktopRequest | typeof TRANSLATOR_DRAIN;

interface Served<R extends Route> {
  readonly kind: "served";
  readonly route: R;
}
interface NotOnCodex {
  readonly kind: "not-on-codex";
  readonly reason: string;
}
interface NothingToDo {
  readonly kind: "nothing-to-do";
  readonly why: string;
}
type Decision = Served<Route> | NotOnCodex | NothingToDo;

const decisionRows = namingEvery<CodexRequestName, Decision>();

function served<R extends Route>(route: R): Served<R> {
  return { kind: "served", route };
}

function refuse(reason: string): NotOnCodex {
  return { kind: "not-on-codex", reason };
}

function done(why: string): NothingToDo {
  return { kind: "nothing-to-do", why };
}

const ONE_FOLDER = "this session keeps Codex in the folder its thread opened in";
const NO_PERMISSION_RULES = "codex does not apply Claude Code's permission rules";
const NO_HOOKS = "codex does not run Claude Code's hooks";
const NO_PLUGINS = "codex does not load Claude Code's plugins";
const MCP_AT_LAUNCH = "this session gives Codex its MCP servers as launch flags when the thread opens";
const NO_MCP_SIGN_IN = "codex signs in to its own MCP servers";
const NO_CLAUDE_SIGN_IN = "codex signs in to its own account, not to Claude";
const NO_CHROME = "codex does not drive Claude in Chrome";
const NO_BROWSER_HOST = "this session does not use Desktop's Browser";
const NO_TOOL_HOST = "this session runs no tool host for Desktop";
const NO_REMOTE_CONTROL = "this session does not take part in Remote Control";
const NO_PEER_HOLD = "this session does not serve Desktop's holding of messages between sessions";
const NO_SPEND_TAGS = "codex does not tag its usage with Claude Code's spend tags";
const NO_UI_SURFACE = "this session has no UI surface for Desktop to draw or drive";
const NO_SUGGESTIONS = "this session makes no prompt suggestions";
const TELEMETRY = "telemetry";

const CODEX_DECISION_ROWS = decisionRows([
  ["initialize", served("in-queue")],
  ["rename_session", served("in-queue")],
  ["get_context_usage", served("once-initialized")],
  ["mcp_status", served("once-initialized")],
  ["set_model", served("once-initialized")],
  ["apply_flag_settings", served("once-initialized")],
  ["set_permission_mode", served("at-once")],
  ["interrupt", served("at-once")],
  ["cancel_async_message", served("at-once")],
  ["update_queued_message", served("at-once")],
  ["stop_task", served("at-once")],
  ["background_tasks", served("at-once")],
  ["rewind_files", served("at-once")],
  ["get_binary_version", served("at-once")],
  ["get_usage", served("at-once")],
  [TRANSLATOR_DRAIN, served("drain")],

  ["end_session", done("the session ends when Desktop closes its input")],
  ["seed_read_state", done("Claude Code's read-before-edit record has no counterpart in this session")],
  ["prompt_draft_activity", done(NO_SUGGESTIONS)],
  ["set_prompt_suggestions_paused", done(NO_SUGGESTIONS)],
  ["set_chrome_browser_hints", done(NO_CHROME)],
  ["host_sleep_notice", done("this session keeps no timers for a sleep to have delayed")],
  ["set_message_waiting", done("this session starts no turn of its own for a waiting message")],
  ["message_rated", done(TELEMETRY)],
  ["submit_feedback", done(TELEMETRY)],
  ["submit_survey_feedback", done(TELEMETRY)],

  ["add_directory", refuse(ONE_FOLDER)],
  ["set_cwd", refuse(ONE_FOLDER)],
  ["rewind_conversation", refuse("this session does not rewind Codex threads")],
  ["fork_conversation", refuse("this session does not fork Codex threads")],
  ["export_conversation", refuse("the conversation is Desktop's own transcript file")],
  ["side_question", refuse("this session has no way to ask Codex a question outside its thread")],
  ["generate_session_title", refuse("this session offers no title generation; rename the session instead")],
  ["set_max_thinking_tokens", refuse("codex sets reasoning by effort level, not by a token budget")],
  ["get_settings", refuse("this session does not report Claude Code's settings")],
  ["update_settings", refuse("codex does not read Claude Code's settings files")],
  ["list_permission_rules", refuse(NO_PERMISSION_RULES)],
  ["set_mcp_permission_mode_override", refuse(NO_PERMISSION_RULES)],
  ["get_hooks_listing", refuse(NO_HOOKS)],
  ["set_hook_idle", refuse(NO_HOOKS)],
  ["reload_plugins", refuse(NO_PLUGINS)],
  ["set_account_disabled_plugins", refuse(NO_PLUGINS)],
  ["reload_skills", refuse("codex loads skills on its own rather than through Claude Code's skill table")],
  ["reload_output_styles", refuse("codex does not apply Claude Code's output styles")],
  ["mcp_set_servers", refuse(MCP_AT_LAUNCH)],
  ["mcp_reconnect", refuse(MCP_AT_LAUNCH)],
  ["mcp_toggle", refuse(MCP_AT_LAUNCH)],
  ["mcp_read_resource", refuse("codex holds the connection to its MCP servers")],
  ["mcp_message", refuse("this session forwards only the replies to calls Codex made")],
  ["mcp_call", refuse("Desktop cannot call Codex's MCP tools through this session")],
  ["mcp_app_servers", refuse("this session offers no MCP apps")],
  ["mcp_authenticate", refuse(NO_MCP_SIGN_IN)],
  ["mcp_clear_auth", refuse(NO_MCP_SIGN_IN)],
  ["mcp_oauth_callback_url", refuse(NO_MCP_SIGN_IN)],
  ["channel_enable", refuse("this session passes no channel messages from MCP servers to Codex")],
  ["claude_authenticate", refuse(NO_CLAUDE_SIGN_IN)],
  ["claude_oauth_callback", refuse(NO_CLAUDE_SIGN_IN)],
  ["claude_oauth_wait_for_completion", refuse(NO_CLAUDE_SIGN_IN)],
  ["start_shell_task", refuse("this session does not start shell tasks for Desktop")],
  ["get_task_output", refuse("codex keeps command output in its own rollout log")],
  ["send_task_message", refuse("this session cannot send a message to a running Codex command")],
  ["read_file", refuse("this session does not serve Desktop's file viewer")],
  ["list_directory", refuse("this session does not serve Desktop's file browser")],
  ["get_workspace_diff", refuse("this session does not compute the workspace diff for Desktop")],
  ["file_suggestions", refuse("this session offers no file suggestions for Desktop's prompt box")],
  ["prefetch_attachments", refuse("this session does not prefetch attachments for Desktop")],
  ["get_plan", refuse("codex keeps no Claude Code plan file")],
  ["get_status", refuse("codex reports no Claude Code status")],
  ["get_memory_dialog", refuse("codex keeps no Claude Code memory files")],
  ["get_sandbox_dialog", refuse("codex runs its own sandbox, not Claude Code's")],
  ["get_skills_dialog", refuse("this session has no skills dialog")],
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
  ["ultrareview_launch", refuse("this session cannot launch an ultrareview")],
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

type DecisionRow = (typeof CODEX_DECISION_ROWS)[number];
type CodexServedOn<R extends Route> = Extract<DecisionRow, readonly [CodexRequestName, Served<R>]>[0];
type CodexQueuedRequest = CodexServedOn<"once-initialized" | "in-queue">;
type Unserved = NotOnCodex | NothingToDo;
type UnservedRow = Extract<DecisionRow, readonly [CodexRequestName, Unserved]>;
type CodexUnservedRequest = UnservedRow[0];

function isUnservedRow(row: DecisionRow): row is UnservedRow {
  return row[1].kind !== "served";
}

const REQUEST_NAMES: ReadonlySet<string> = new Set(CODEX_DECISION_ROWS.map(([name]) => name));
const DECISIONS = readerOf<CodexRequestName, Decision>(CODEX_DECISION_ROWS);
const UNSERVED = readerOf<CodexUnservedRequest, Unserved>(CODEX_DECISION_ROWS.filter(isUnservedRow));

function isCodexRequestName(name: string): name is CodexRequestName {
  return REQUEST_NAMES.has(name);
}

/** What a request line names: a request this table decides, or a broken line carrying whatever name it gave. */
type CodexRequestNaming =
  | {
      readonly kind: "named";
      readonly name: CodexRequestName;
      /** The fields the request carries besides its name. */
      readonly fields: readonly string[];
    }
  | { readonly kind: "broken"; readonly given: string | undefined };

/**
 * The one place under `apps/pipe/src/codex/` that reads a request's name (`ast-grep/rules/codex-requests-by-table.yml`):
 * everything else works from what this returns, so no request is decided outside the table.
 */
function codexRequestNameOf(request: JsonRecord): CodexRequestNaming {
  const subtype = stringField(request, "subtype");
  if (subtype === undefined || !isCodexRequestName(subtype)) {
    return { kind: "broken", given: subtype };
  }
  return { kind: "named", name: subtype, fields: Object.keys(request).filter((key) => key !== "subtype") };
}

function codexDecisionOf(name: CodexRequestName): Decision {
  return DECISIONS(name);
}

function isCodexServedOn<R extends Route>(name: CodexRequestName, route: R): name is CodexServedOn<R> {
  const decision = codexDecisionOf(name);
  return decision.kind === "served" && decision.route === route;
}

function isCodexQueued(name: CodexRequestName): name is CodexQueuedRequest {
  return isCodexServedOn(name, "once-initialized") || isCodexServedOn(name, "in-queue");
}

/** The answer to a request the table answers at once without serving it: refused with its reason, or done. */
function codexUnservedReplyOf(requestId: string, name: CodexUnservedRequest): JsonRecord {
  const answer = UNSERVED(name);
  if (answer.kind === "nothing-to-do") {
    return controlOk(requestId);
  }
  return unsupportedReplyOf(requestId, `${name} is not offered on codex: ${answer.reason}`);
}

export type { CodexQueuedRequest, CodexRequestName, CodexServedOn };
export {
  CODEX_DECISION_ROWS,
  codexDecisionOf,
  codexRequestNameOf,
  codexUnservedReplyOf,
  isCodexQueued,
  isCodexServedOn,
};
