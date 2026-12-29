import type { JsonRecord } from "./acp.types.ts";
import { recordField, stringField } from "./acp-json.policy.ts";

/*
 * Cleans Claude Code and Desktop wrapper noise out of historical transcript records before handing prior turns to
 * `agy`. Sidechains and internal meta records (skill body expansions, local-command caveats, synthetic notices and
 * stop markers) are omitted, while peer deliveries and schedule wake-ups (which `acp-user-author.policy.ts` also
 * records under `isMeta: true`) stay in the conversation. From `user` text blocks and compaction summaries, the
 * `<local-command-*>` blocks go, and so does a `<system-reminder>` of a kind known to be status alone. Every other
 * reminder stays, a kind nobody has listed too: the report of a session the chat started, "You were stopped
 * before you had finished" and the note on a tool call that was cut off stand entirely inside one. The line that
 * says the person interrupted an answer stays as well, or the next model cannot tell the answer was stopped.
 * `assistant` replies and `tool_result` data are not altered.
 */

const REMINDER = /<system-reminder>(?<body>[\s\S]*?)<\/system-reminder>/gu;
/**
 * How the reminders begin that say nothing that outlasts the moment they were written: the sessions linked right
 * then, that pull requests are watched, the tools a summary's conversation had used, and a tool already loaded.
 */
const STATUS_REMINDER =
  /^\s*(?:Linked sessions now\b|"Auto-fix pull requests" is enabled\b|<tools-used-before-summary>|Already available in this conversation\b)/u;
const LOCAL_COMMAND_BLOCKS =
  /<local-command-(?:caveat|stdout|stderr)>[\s\S]*?<\/local-command-(?:caveat|stdout|stderr)>/gu;
const EXCESS_BLANK_LINES = /\n{3,}/gu;

/** Strips status reminders and local-command blocks from historical user text or compaction summaries. */
function cleanHandoffUserText(text: string): string {
  const stripped = text
    .replace(LOCAL_COMMAND_BLOCKS, "")
    .replace(REMINDER, (reminder: string, body: string): string => {
      if (STATUS_REMINDER.test(body)) {
        return "";
      }
      return reminder;
    });
  if (stripped === text) {
    return text;
  }
  if (stripped.trim().length === 0) {
    return "";
  }
  return stripped.replace(EXCESS_BLANK_LINES, "\n\n").replace(/^(?:\r?\n)+|(?:\r?\n)+$/gu, "");
}

/**
 * Whether a transcript record is non-conversational metadata that should never be replayed into a handoff prompt.
 * Peer messages (`origin.kind === "peer"`) and schedule wake-ups (`wakeupSource`) are real turns despite `isMeta`.
 */
function isSkippedHandoffRecord(record: JsonRecord): boolean {
  if (record.isSidechain === true) {
    return true;
  }
  if (record.isMeta !== true) {
    return false;
  }
  if (recordField(record, "origin")?.kind === "peer") {
    return false;
  }
  if (stringField(record, "wakeupSource") !== undefined) {
    return false;
  }
  return true;
}

export { cleanHandoffUserText, isSkippedHandoffRecord };
