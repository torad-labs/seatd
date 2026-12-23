/*
 * Which of `agy`'s calls need the person's leave. Its hook runs before every call, also those `agy` itself never asks
 * about. A tool this does not name needs leave: a new one is asked about until it is known.
 */

const READS: ReadonlySet<string> = new Set([
  "ask_question",
  "command_status",
  "find_by_name",
  "finish",
  "grep_search",
  "invoke_subagent",
  "define_subagent",
  "list_browser_pages",
  "list_dir",
  "list_permissions",
  "list_plugin_accounts",
  "list_resources",
  "manage_inbox",
  "manage_subagents",
  "manage_task",
  "read_browser_page",
  "read_file",
  "read_resource",
  "read_url_content",
  "search_marketplace",
  "search_web",
  "send_message",
  "view_file",
  "wait",
  "wait_5_seconds",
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

/** `mode` is Claude Desktop's permission mode. */
function needsLeave(tool: string, mode: string): boolean {
  if (READS.has(tool)) {
    return false;
  }
  return !(EDITS.has(tool) && EDITING_MODES.has(mode));
}

export { needsLeave };
