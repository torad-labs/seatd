import type { JsonRecord } from "./acp.types.ts";
import { wireObject } from "./acp-json.policy.ts";

/*
 * What a `seatd-pipe --acp` session answers to the Desktop commands it has no handler of its own for
 * (36-agy-capability-map.md section 4). A command whose native effect does not exist on `agy` (telemetry, Claude's
 * read-before-edit state, prompt suggestions) is answered done, as nothing is left undone. A command `agy` offers no
 * way to do is refused as Claude Code refuses one it does not serve, `unsupported_request`, with the reason, so
 * Desktop never takes an empty success for data or an action that did not happen.
 */

const UNSUPPORTED_CODE = "unsupported_request";

/** Commands whose native effect has nothing to act on in an `agy` session. */
const NOTHING_TO_DO: ReadonlySet<string> = new Set([
  "seed_read_state",
  "prompt_draft_activity",
  "message_rated",
  "submit_feedback",
  "submit_survey_feedback",
  "set_prompt_suggestions_paused",
  "set_chrome_browser_hints",
  "end_session",
]);

/** Why `agy` cannot do a command, for each one Desktop is known to send. */
const NOT_OFFERED: ReadonlyMap<string, string> = new Map([
  ["rewind_conversation", "agy cannot drop messages from its own conversation"],
  ["side_question", "agy has no way to answer a question outside its conversation"],
  ["generate_session_title", "agy offers no title generation; rename the session instead"],
  ["set_max_thinking_tokens", "agy sets thinking by level, not by a token budget; set the effort instead"],
  ["get_settings", "agy does not read Claude Code's settings files"],
  ["update_settings", "agy does not read Claude Code's settings files"],
  ["list_permission_rules", "agy does not apply Claude Code's permission rules"],
  ["get_hooks_listing", "agy does not run Claude Code's hooks"],
  ["set_mcp_permission_mode_override", "agy does not apply Claude Code's permission rules"],
  ["reload_plugins", "agy does not load Claude Code's plugins"],
  ["reload_output_styles", "agy does not apply Claude Code's output styles"],
  ["mcp_toggle", "agy keeps the MCP servers it was given for the session"],
  ["mcp_read_resource", "agy holds the connection to its MCP servers"],
  ["mcp_authenticate", "agy signs in to its own MCP servers"],
  ["mcp_clear_auth", "agy signs in to its own MCP servers"],
  ["mcp_oauth_callback_url", "agy signs in to its own MCP servers"],
  ["set_cwd", "agy's working folder is fixed for the session"],
  ["start_shell_task", "this session does not start shell tasks for Desktop"],
  ["get_task_output", "agy keeps a task's output in its own log"],
  ["read_file", "this session does not serve Desktop's file viewer"],
  ["export_conversation", "the conversation is Desktop's own transcript file"],
]);

/** A refusal as Claude Code gives one for a request it does not serve: `unsupported_request`, saying why. */
function unsupportedReplyOf(requestId: string, error: string): JsonRecord {
  return {
    type: "control_response",
    response: {
      subtype: "error",
      error,
      ...wireObject([
        ["request_id", requestId],
        ["error_code", UNSUPPORTED_CODE],
      ]),
    },
  };
}

/** The reply to a Desktop command the session has no handler of its own for. */
function desktopCommandReplyOf(requestId: string, subtype: string | undefined): JsonRecord {
  const name = subtype ?? "";
  if (NOTHING_TO_DO.has(name)) {
    return {
      type: "control_response",
      response: { subtype: "success", response: {}, ...wireObject([["request_id", requestId]]) },
    };
  }
  const reason = NOT_OFFERED.get(name) ?? "it is not one this agy session serves";
  return unsupportedReplyOf(requestId, `${name} is not offered on agy: ${reason}`);
}

export { desktopCommandReplyOf, NOTHING_TO_DO, UNSUPPORTED_CODE, unsupportedReplyOf };
