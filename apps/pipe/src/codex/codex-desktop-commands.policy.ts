import type { JsonRecord } from "../acp/acp.types.ts";
import { controlOk } from "../acp/acp-control-frames.policy.ts";
import { unsupportedReplyOf } from "../acp/acp-desktop-commands.policy.ts";
import { NOTHING_TO_DO } from "../acp/acp-request-decisions.policy.ts";

/*
 * Replies for Desktop `control_request` commands that `seatd-pipe --codex` has no dedicated handler for.
 * Benign notifications whose native effect does not exist on Codex (`NOTHING_TO_DO`) answer `controlOk`.
 * Commands that ask for data or mutations Codex cannot perform answer `unsupported_request` with the reason,
 * so Desktop never mistakes an empty `{}` success for applied configuration or executed state changes.
 */

const NOT_OFFERED_ON_CODEX: ReadonlyMap<string, string> = new Map([
  ["rewind_conversation", "codex cannot drop messages from its own thread"],
  ["side_question", "codex has no way to answer a question outside its thread"],
  ["generate_session_title", "codex offers no title generation; rename the session instead"],
  ["set_max_thinking_tokens", "codex sets reasoning by effort level, not by a token budget"],
  ["get_settings", "codex does not read Claude Code's settings files"],
  ["update_settings", "codex does not read Claude Code's settings files"],
  ["list_permission_rules", "codex does not apply Claude Code's permission rules"],
  ["get_hooks_listing", "codex does not run Claude Code's hooks"],
  ["set_mcp_permission_mode_override", "codex does not apply Claude Code's permission rules"],
  ["reload_plugins", "codex does not load Claude Code's plugins"],
  ["reload_skills", "codex loads skills on its own rather than through Claude Code's skill table"],
  ["reload_output_styles", "codex does not apply Claude Code's output styles"],
  ["mcp_set_servers", "codex receives its MCP servers via launch flags at thread startup"],
  ["set_mcp_servers", "codex receives its MCP servers via launch flags at thread startup"],
  ["mcp_reconnect", "codex receives its MCP servers via launch flags at thread startup"],
  ["mcp_toggle", "codex keeps the MCP servers it was given for the thread"],
  ["mcp_read_resource", "codex holds the connection to its MCP servers"],
  ["mcp_authenticate", "codex signs in to its own MCP servers"],
  ["mcp_clear_auth", "codex signs in to its own MCP servers"],
  ["mcp_oauth_callback_url", "codex signs in to its own MCP servers"],
  ["set_cwd", "codex's working folder is fixed for the thread"],
  ["start_shell_task", "this session does not start shell tasks for Desktop"],
  ["get_task_output", "codex keeps command output in its own rollout log"],
  ["read_file", "this session does not serve Desktop's file viewer"],
  ["export_conversation", "the conversation is Desktop's own transcript file"],
]);

/** Returns a benign no-op acknowledgment, partial capability reply, or `unsupported_request` refusal for Codex. */
function codexDesktopCommandReplyOf(requestId: string, subtype: string | undefined): JsonRecord {
  const name = subtype ?? "";
  if (name === "rewind_files") {
    return controlOk(requestId, {
      canRewind: false,
      error: "codex keeps no checkpoints of the files it changed",
    });
  }
  if (name === "set_message_waiting" || NOTHING_TO_DO.has(name)) {
    return controlOk(requestId);
  }
  const reason = NOT_OFFERED_ON_CODEX.get(name) ?? "it is not one this codex session serves";
  return unsupportedReplyOf(requestId, `${name} is not offered on codex: ${reason}`);
}

export { codexDesktopCommandReplyOf };
