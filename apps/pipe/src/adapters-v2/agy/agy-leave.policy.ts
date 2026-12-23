import { stringField } from "../../acp/acp-json.policy.ts";
import type { JsonRecord } from "../../acp/acp-json.types.ts";
import { conversationFilesOf, OWN_READS } from "../../adapters/agy-state/agy-paths.policy.ts";

/*
 * Which of `agy`'s calls need the person's leave. Its hook runs before every call, also those `agy` itself never asks
 * about. A tool this does not name always needs leave: a new one is asked about until it is known.
 */

/** Tools that touch no file and run nothing. */
const FREE: ReadonlySet<string> = new Set([
  "ask_question",
  "command_status",
  "finish",
  "invoke_subagent",
  "define_subagent",
  "list_browser_pages",
  "list_permissions",
  "list_plugin_accounts",
  "list_resources",
  "manage_inbox",
  "manage_subagents",
  "read_browser_page",
  "read_resource",
  "read_url_content",
  "search_marketplace",
  "search_web",
  "send_message",
  "wait",
  "wait_5_seconds",
]);
const READS: ReadonlySet<string> = new Set([
  "find_by_name",
  "grep_search",
  "list_dir",
  "read_file",
  "view_file",
]);
const EDITS: ReadonlySet<string> = new Set([
  "edit_file",
  "multi_replace_file_content",
  "notebook_edit",
  "replace_file_content",
  "sed_file",
  "write_file",
  "write_to_file",
]);
const EDITING_MODES: ReadonlySet<string> = new Set(["acceptEdits", "auto"]);
/** What `manage_task` does that runs nothing: `send_input` types into a running shell (agy 1.6.3). */
const FREE_TASK_ACTIONS: ReadonlySet<string> = new Set(["list", "status", "kill"]);

/** Where a tool may go without the person's leave. */
interface Reach {
  /** Whether the session's folders are open to it. */
  readonly isSessionOpen: boolean;
  /** Folders of `agy`'s own that are, under the home folder. */
  readonly own: readonly string[];
}

interface LeaveCall {
  readonly tool: string;
  readonly input: JsonRecord;
}

function isFree({ tool, input }: LeaveCall): boolean {
  return (
    FREE.has(tool) || (tool === "manage_task" && FREE_TASK_ACTIONS.has(stringField(input, "Action") ?? ""))
  );
}

/** Where the call may go without the person's leave in Claude Desktop's permission mode, or that it may go anywhere. */
function reachOf(
  call: LeaveCall,
  session: { readonly mode: string; readonly conversation: string },
): "anywhere" | Reach {
  const { tool } = call;
  const files = conversationFilesOf(session.conversation);
  if (isFree(call) || (READS.has(tool) && session.mode === "auto")) {
    return "anywhere";
  }
  if (READS.has(tool)) {
    return { isSessionOpen: true, own: [files, ...OWN_READS] };
  }
  if (EDITS.has(tool)) {
    return { isSessionOpen: EDITING_MODES.has(session.mode), own: [files] };
  }
  return { isSessionOpen: false, own: [] };
}

/** Whether the tool only reads files: in the working directory, when its call names no place. */
function isRead(tool: string): boolean {
  return READS.has(tool);
}

export { isRead, reachOf };
