import type { JsonRecord, JsonValue } from "./acp.types.ts";
import { isJsonRecord, parseJsonRecordLine, recordField, stringField } from "./acp-json.policy.ts";
import { withAnsweredPeerTurns, withOwedPeerTurns } from "./acp-peer-owed.policy.ts";

/*
 * What a model is told of a conversation that switches to it: a lossy text of the turns in the Claude transcript,
 * whole (a new session) or only those since its own last turn (a delta). A transcript that was compacted is read
 * from its last compaction on, since what came before is what the compaction's summary already says, and that
 * summary goes first. A delta that holds a compaction holds one another model made since the receiving model's last
 * turn, so the summary goes with it too.
 *
 * A bare `enqueue` alone is never handed over: a human message queued in the bridge was not yet given to the model
 * and will run as its own turn next, so turning it into history would duplicate it. An `absorbed_mid_turn` record
 * without a user line still stands in as history for a fresh conversation, not as new history for a conversation
 * that already resumed. Peer recovery is separate.
 */

const QUEUE_OPERATION = "queue-operation";
/** Claude Code's reason for a queued message a running turn took in, which was not taken back. */
const ABSORBED_MID_TURN = "absorbed_mid_turn";
const MAX_HANDOFF_CHARS = 32_000;
const MAX_BLOCK_CHARS = 2000;
const MAX_COMPACTED_CHARS = 16_000;
const COMPACTED_HEADER = "Summary of the conversation before these turns:\n";
const HANDOFF_HEADER =
  "You are continuing an existing conversation that switched from another model. Below is a compact transcript of prior turns (text and tool calls only). Use it as background context for the user's message below without repeating this handoff.\n\n";
const DELTA_HANDOFF_HEADER =
  "The user spoke with another model since your last turn. Below are only the new turns that happened in between. Use them as background context for the user's message below without repeating this handoff.\n\n";

function clipped(text: string, limit: number): string {
  if (text.length <= limit) {
    return text;
  }
  return `${text.slice(0, limit)}...`;
}

function blockSummaryOf(block: JsonRecord): string | undefined {
  const kind = stringField(block, "type");
  if (kind === "text") {
    const text = stringField(block, "text")?.trim() ?? "";
    if (text.length > 0) {
      return clipped(text, MAX_BLOCK_CHARS);
    }
    return undefined;
  }
  if (kind === "tool_use") {
    return `[called tool ${stringField(block, "name") ?? "Tool"}]`;
  }
  return undefined;
}

function summarizeContent(content: JsonValue | undefined): string {
  if (typeof content === "string") {
    return clipped(content.trim(), MAX_BLOCK_CHARS);
  }
  if (!Array.isArray(content)) {
    return "";
  }
  const parts: string[] = [];
  for (const block of content.filter(isJsonRecord)) {
    const summary = blockSummaryOf(block);
    if (summary !== undefined) {
      parts.push(summary);
    }
  }
  return parts.join("\n");
}

function turnLineSummaryOf(record: JsonRecord): string | undefined {
  const kind = stringField(record, "type");
  const message = recordField(record, "message");
  if ((kind !== "user" && kind !== "assistant") || message === undefined) {
    return undefined;
  }
  const text = summarizeContent(message.content);
  if (text.length === 0) {
    return undefined;
  }
  if (kind === "user") {
    return `User: ${text}`;
  }
  return `Assistant: ${text}`;
}

/**
 * The records as turns, an absorbed message that was not yet shown (a `user` line of its uuid) read as the user's
 * turn in its enqueue's place for a fresh conversation. A bare enqueue still waiting in the bridge's queue is left
 * alone, and a peer's enqueue is left alone here since `withOwedPeerTurns` reads those by `dequeue`.
 */
function withUnshownQueued(records: readonly JsonRecord[], isResumed: boolean): readonly JsonRecord[] {
  const settled = new Set<string>();
  const absorbed = new Set<string>();
  for (const record of records) {
    const kind = stringField(record, "type");
    if (kind === "user") {
      settled.add(stringField(record, "uuid") ?? "");
    } else if (kind === QUEUE_OPERATION && stringField(record, "operation") === "remove") {
      const uuid = stringField(record, "commandUuid") ?? "";
      if (stringField(record, "reason") === ABSORBED_MID_TURN) {
        absorbed.add(uuid);
      } else {
        settled.add(uuid);
      }
    }
  }
  return records.map((record): JsonRecord => {
    const queued = stringField(record, "commandUuid");
    const content = stringField(record, "content");
    const origin = recordField(record, "origin");
    if (
      isResumed ||
      stringField(record, "type") !== QUEUE_OPERATION ||
      stringField(record, "operation") !== "enqueue" ||
      queued === undefined ||
      content === undefined ||
      settled.has(queued) ||
      stringField(origin, "kind") === "peer" ||
      !absorbed.has(queued)
    ) {
      return record;
    }
    return { type: "user", uuid: queued, message: { role: "user", content } };
  });
}

function sliceRecordsAfterUuid(
  records: readonly JsonRecord[],
  afterUuid: string | null | undefined,
): { readonly records: readonly JsonRecord[]; readonly isDelta: boolean } {
  if (afterUuid === undefined || afterUuid === null || afterUuid.length === 0) {
    return { records, isDelta: false };
  }
  let matchIndex = -1;
  for (let index = records.length - 1; index >= 0; index -= 1) {
    if (stringField(records[index], "uuid") === afterUuid) {
      matchIndex = index;
      break;
    }
  }
  if (matchIndex === -1) {
    return { records, isDelta: false };
  }
  return { records: records.slice(matchIndex + 1), isDelta: true };
}

/**
 * The records after the transcript's last compaction, and that compaction's summary. What came before it is what the
 * summary already says, and the summary itself is no turn of the user's.
 */
function sinceLastCompaction(records: readonly JsonRecord[]): {
  readonly records: readonly JsonRecord[];
  readonly summary: string | undefined;
} {
  let boundaryAt = -1;
  for (let index = records.length - 1; index >= 0; index -= 1) {
    if (stringField(records[index], "subtype") === "compact_boundary") {
      boundaryAt = index;
      break;
    }
  }
  const after = records.slice(boundaryAt + 1);
  const summaryRecord = after.find((record) => record.isCompactSummary === true);
  return {
    records: after.filter((record) => record.isCompactSummary !== true),
    summary: stringField(recordField(summaryRecord, "message"), "content"),
  };
}

function recordsOfJsonl(jsonl: string | undefined): readonly JsonRecord[] {
  if (jsonl === undefined || jsonl.trim().length === 0) {
    return [];
  }
  const parsed: JsonRecord[] = [];
  for (const rawLine of jsonl.split("\n")) {
    const record = parseJsonRecordLine(rawLine);
    if (record !== undefined) {
      parsed.push(record);
    }
  }
  return parsed;
}

/**
 * Builds one lossy handoff prompt (full or delta after `afterUuid`) from an existing Claude transcript. A delta for a
 * conversation `agy` took back leaves the peer messages it is owed out, since those go over on their own.
 */
interface HandoffOptions {
  readonly afterUuid?: string | null | undefined;
  readonly shouldIncludeOwedPeerTurns?: boolean;
  readonly isResumed?: boolean;
  readonly resumedAgySessionId?: string | undefined;
}

function belongsToResumedConversation(record: JsonRecord, sessionId: string | undefined): boolean {
  if (sessionId === undefined || stringField(record, "type") !== "user") {
    return false;
  }
  const origin = recordField(record, "origin");
  return origin?.seatdInbox === true && stringField(origin, "agySessionId") === sessionId;
}

function inboxIntakeOf(records: readonly JsonRecord[]): ReadonlySet<string> {
  const confirmed = new Set<string>();
  for (const record of records) {
    if (
      record.type === QUEUE_OPERATION &&
      record.operation === "remove" &&
      (record.reason === "inbox_entered" || record.reason === ABSORBED_MID_TURN) &&
      typeof record.commandUuid === "string"
    ) {
      confirmed.add(record.commandUuid);
    }
  }
  return confirmed;
}

function isUnconfirmedUserLine(record: JsonRecord, confirmed: ReadonlySet<string>): boolean {
  const origin = recordField(record, "origin");
  return (
    record.type === "user" &&
    origin?.inboxIntake === "pending" &&
    !confirmed.has(stringField(record, "uuid") ?? "")
  );
}

function handoffPromptOf(jsonl: string | undefined, options?: HandoffOptions): string | undefined {
  const parsed = recordsOfJsonl(jsonl);
  if (parsed.length === 0) {
    return undefined;
  }
  let read = withUnshownQueued(parsed, options?.isResumed === true);
  if (options?.isResumed !== true) {
    // A conversation that holds nothing reads an answered peer message where it arrived; a resumed one has it.
    read = withAnsweredPeerTurns(read);
  }
  if (options?.shouldIncludeOwedPeerTurns === true) {
    read = withOwedPeerTurns(read);
  }
  const sliced = sliceRecordsAfterUuid(read, options?.afterUuid);
  const kept = sinceLastCompaction(sliced.records);
  const confirmedIntake = inboxIntakeOf(parsed);
  const turns: string[] = [];
  for (const record of kept.records) {
    const summary = turnLineSummaryOf(record);
    if (
      summary !== undefined &&
      !isUnconfirmedUserLine(record, confirmedIntake) &&
      !belongsToResumedConversation(record, options?.resumedAgySessionId)
    ) {
      turns.push(summary);
    }
  }
  let header = HANDOFF_HEADER;
  if (sliced.isDelta) {
    header = DELTA_HANDOFF_HEADER;
  }
  // A compaction among the turns handed over was made since the receiving model's last turn, by another model.
  let earlier = "";
  if (kept.summary !== undefined) {
    earlier = `${COMPACTED_HEADER}${clipped(kept.summary, MAX_COMPACTED_CHARS)}\n\n`;
  }
  if (turns.length === 0 && earlier.length === 0) {
    return undefined;
  }
  const joined = turns.join("\n\n");
  const room = MAX_HANDOFF_CHARS - earlier.length;
  return `${header}${earlier}${joined.slice(Math.max(0, joined.length - room))}`;
}

export { handoffPromptOf, recordsOfJsonl };
