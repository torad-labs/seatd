/*
 * The requests of Desktop's that the `agy` and the Codex translator decide alike, for a reason that lies in the
 * translator and not in the agent. Each table takes these rows beside its own (`acp-request-decisions.policy.ts`,
 * `codex-request-decisions.policy.ts`); a request the two come to decide differently moves into both.
 */

interface Refused {
  readonly kind: "refused";
  readonly reason: string;
}
interface NothingToDo {
  readonly kind: "nothing-to-do";
  readonly why: string;
}

function refuse(reason: string): Refused {
  return { kind: "refused", reason };
}

function done(why: string): NothingToDo {
  return { kind: "nothing-to-do", why };
}

const TELEMETRY = done("telemetry");
const REMOTE_FILES = refuse(
  "Desktop asks this of a session on another machine, and reads this one's folders itself",
);
const NO_BROWSER_HOST = refuse("this session does not use Desktop's Browser");
const NO_TOOL_HOST = refuse("this session runs no tool host for Desktop");
const NO_REMOTE_CONTROL = refuse("this session does not take part in Remote Control");
const NO_PEER_HOLD = refuse("this session does not serve Desktop's holding of messages between sessions");
const NO_UI_SURFACE = refuse("this session has no UI surface for Desktop to draw or drive");

const SHARED_REQUEST_ROWS = [
  ["end_session", done("the session ends when Desktop closes its input")],
  ["message_rated", TELEMETRY],
  ["submit_feedback", TELEMETRY],
  ["submit_survey_feedback", TELEMETRY],
  [
    "fork_conversation",
    refuse("a running session does not copy itself; starting one with --resume and --fork-session does"),
  ],
  ["claim_session", refuse("this session cannot be handed to another host")],
  ["start_shell_task", refuse("this session does not start shell tasks for Desktop")],
  ["prefetch_attachments", refuse("this session does not prefetch attachments for Desktop")],
  [
    "read_file",
    refuse("this session does not check whether a file may be uploaded; Desktop reads its files itself"),
  ],
  ["list_directory", REMOTE_FILES],
  ["get_workspace_diff", REMOTE_FILES],
  ["file_suggestions", REMOTE_FILES],
  ["offer_browser_host", NO_BROWSER_HOST],
  ["detach_browser_host", NO_BROWSER_HOST],
  ["detach_tool_host", NO_TOOL_HOST],
  ["remote_tools_announce", NO_TOOL_HOST],
  ["remote_control", NO_REMOTE_CONTROL],
  ["ask_remote_control_permission", NO_REMOTE_CONTROL],
  ["set_host_prompt_open", NO_REMOTE_CONTROL],
  ["set_peer_delivery", NO_PEER_HOLD],
  ["decide_held_peer_message", NO_PEER_HOLD],
  ["ui_attach", NO_UI_SURFACE],
  ["ui_client_fault", NO_UI_SURFACE],
  ["ui_client_module", NO_UI_SURFACE],
  ["ui_client_press", NO_UI_SURFACE],
  ["ui_close", NO_UI_SURFACE],
  ["ui_detach", NO_UI_SURFACE],
  ["ui_focus", NO_UI_SURFACE],
  ["ui_input", NO_UI_SURFACE],
  ["ui_message", NO_UI_SURFACE],
  ["ui_pane_focus", NO_UI_SURFACE],
  ["ui_pane_show", NO_UI_SURFACE],
  ["ui_panes", NO_UI_SURFACE],
  ["ui_press", NO_UI_SURFACE],
  ["ui_prompt_edit", NO_UI_SURFACE],
  ["ui_render", NO_UI_SURFACE],
  ["ui_scroll", NO_UI_SURFACE],
  ["ui_select", NO_UI_SURFACE],
] as const;

export type { NothingToDo, Refused };
export { done, refuse, SHARED_REQUEST_ROWS };
