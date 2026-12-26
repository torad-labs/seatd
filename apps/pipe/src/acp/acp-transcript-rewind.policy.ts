import type { JsonRecord, JsonValue } from "./acp.types.ts";
import { parseJsonRecordLine, stringField } from "./acp-json.policy.ts";

/*
 * A Claude transcript with some of its last messages taken back. A fork begins with a copy of another session's
 * transcript, up to a message or whole. A rewind leaves the lines where they are, since a transcript is only added
 * to, and writes Claude Code's own mark of one: a `last-prompt` line with `rewound`, whose `leafUuid` is the message
 * the conversation goes on from. Every reader is given the transcript without what a mark took back.
 */

const REWIND_MARK_TYPE = "last-prompt";
/** Lines that are the session's rather than the conversation's: a rewind keeps them. */
const SESSION_LINES: ReadonlySet<string | undefined> = new Set(["custom-title", "ai-title"]);

function uuidOf(line: string): string | undefined {
  return stringField(parseJsonRecordLine(line), "uuid");
}

/** The mark that the conversation of `sessionId` goes on from `leafUuid`; from nothing, when that is null. */
function rewindMarkOf(sessionId: string, leafUuid: string | null): string {
  return JSON.stringify({ type: REWIND_MARK_TYPE, leafUuid, explicit: true, sessionId, rewound: true });
}

/** How many of `lines` a mark keeps. One naming a message they do not hold says nothing of them, and keeps all. */
function endOf(lines: readonly string[], leafUuid: JsonValue | undefined): number {
  if (leafUuid === null) {
    return 0;
  }
  const at = lines.findLastIndex((line) => uuidOf(line) === leafUuid);
  if (leafUuid === undefined || at === -1) {
    return lines.length;
  }
  return at + 1;
}

/** `jsonl` without the messages its rewinds took back. */
function currentTranscriptOf(jsonl: string): string {
  let kept: string[] = [];
  for (const line of jsonl.split("\n")) {
    const record = parseJsonRecordLine(line);
    if (record?.type === REWIND_MARK_TYPE && record.rewound === true) {
      const end = endOf(kept, record.leafUuid);
      kept = kept.filter(
        (before, at) => at < end || SESSION_LINES.has(stringField(parseJsonRecordLine(before), "type")),
      );
    }
    kept.push(line);
  }
  return kept.join("\n");
}

function copiedLineOf(line: string, sessionId: string): string {
  const record: JsonRecord | undefined = parseJsonRecordLine(line);
  if (record?.sessionId === undefined) {
    return line;
  }
  return JSON.stringify({ ...record, sessionId });
}

/**
 * The transcript `jsonl` as session `sessionId`'s own, through the message `through` or whole when none is named.
 * Nothing when it holds no message of that name.
 */
function transcriptCopyOf(
  jsonl: string,
  copy: { readonly sessionId: string; readonly through: string | undefined },
): string | undefined {
  const { sessionId, through } = copy;
  let lines = jsonl.trimEnd().split("\n");
  if (through !== undefined) {
    const end = lines.findLastIndex((line) => uuidOf(line) === through);
    if (end === -1) {
      return undefined;
    }
    lines = lines.slice(0, end + 1);
  }
  return lines.map((line) => copiedLineOf(line, sessionId)).join("\n");
}

export { currentTranscriptOf, rewindMarkOf, transcriptCopyOf };
