import type { JsonRecord } from "./acp.types.ts";
import { recordField, stringField } from "./acp-json.policy.ts";

/*
 * Cleans Claude Code and Desktop wrapper noise out of historical transcript records before handing prior turns to
 * `agy`. Sidechains and internal meta records (skill body expansions, local-command caveats, synthetic notices and
 * stop markers) are omitted, while peer deliveries and schedule wake-ups (which `acp-user-author.policy.ts` also
 * records under `isMeta: true`) stay in the conversation. Inline `<system-reminder>`, `<local-command-*>`, and
 * synthetic interruption markers are stripped from `user` text blocks and compaction summaries without altering
 * `assistant` replies or `tool_result` data.
 */

const USER_NOISE_BLOCKS =
  /<system-reminder>[\s\S]*?<\/system-reminder>|<local-command-(?:caveat|stdout|stderr)>[\s\S]*?<\/local-command-(?:caveat|stdout|stderr)>|\[Request interrupted by user(?: for tool use)?\]/gu;
const EXCESS_BLANK_LINES = /\n{3,}/gu;

/** Strips injected Desktop/CLI wrapper blocks from historical user text or compaction summaries. */
function cleanHandoffUserText(text: string): string {
  const stripped = text.replace(USER_NOISE_BLOCKS, "");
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
