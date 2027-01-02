import { parseJsonRecordLine, stringField } from "../acp/acp-json.policy.ts";
import type { JsonRecord } from "../acp/acp-json.types.ts";
import type { QueueOperationInput, TranscriptOwner } from "../acp/acp-transcript.policy.ts";
import type { RecordedAuthor } from "../acp/acp-user-author.policy.ts";
import { mirrorAgyChunkToClaudeLines } from "../acp/agy-mirror.policy.ts";

/*
 * Claude Desktop shows a chat it opens again from a file Claude Code keeps of it. AGY keeps its own record of the
 * chat, and this projects what that file does not hold yet. Each line's id comes from AGY's own step, so projecting
 * a step again names the same line, and nothing has to be remembered of what was written.
 */

/** A digest's digits, as a UUID's five parts. The version and the variant take the place of a digit each. */
const PARTS = /^(?<time>.{8})(?<high>.{4}).(?<low>.{3}).(?<clock>.{3})(?<node>.{12}).*$/u;
/** The mark of an id made from a step: the version digit no other writer of these files uses. */
const OWN_VERSION = "8";
const VERSION_AT = 14;

/** What the history says beside AGY's own record when AGY read messages of other programs, or never will. */
interface HistoryNote {
  /** How many rows of AGY's record the connection has read. Of a later one, its sender is not told of yet. */
  readonly rows?: number;
  /** AGY's step that read them. The history is told up to there. */
  readonly through?: number;
  /** Who wrote that step, when it is one message of one sender. AGY keeps every input as the person's. */
  readonly author?: RecordedAuthor;
  readonly operations: readonly Omit<QueueOperationInput, "sessionId" | "timestamp">[];
}

function lineIdOf(seed: string): string {
  const digits = new Bun.CryptoHasher("sha256").update(seed).digest("hex");
  return digits.replace(PARTS, `$<time>-$<high>-${OWN_VERSION}$<low>-a$<clock>-$<node>`);
}

function timeOf(row: JsonRecord, name: string): number {
  return Date.parse(stringField(row, name) ?? "") || 0;
}

/** The lines of the step a note is about, with who wrote it. */
function authored(
  lines: readonly string[],
  row: JsonRecord,
  note: HistoryNote | undefined,
): readonly string[] {
  if (note?.author === undefined || row.step_index !== note.through) {
    return lines;
  }
  const { author } = note;
  return lines.map((line) => JSON.stringify({ ...parseJsonRecordLine(line), ...author }));
}

/** The lines of `rows`, AGY's record of the chat, that come after all `written` holds of it. */
function missingLines(
  rows: readonly JsonRecord[],
  written: string,
  { owner, note }: { readonly owner: TranscriptOwner; readonly note?: HistoryNote | undefined },
): string[] {
  const kept = written
    .split("\n")
    .map((line) => parseJsonRecordLine(line))
    .filter((line) => line !== undefined);
  const ids = new Set(kept.map((line) => stringField(line, "uuid")));
  const last = kept.findLast((line) => stringField(line, "uuid") !== undefined);
  const end = stringField(last, "uuid") ?? null;
  // Another writer of the file, such as the mirror of AGY's own chats, has every step up to its newest line. A line
  // without an id tells of a message's way through the queue, and holds no step.
  const covered = kept
    .filter((line) => (stringField(line, "uuid")?.charAt(VERSION_AT) ?? OWN_VERSION) !== OWN_VERSION)
    .reduce((newest, line) => Math.max(newest, timeOf(line, "timestamp")), 0);
  let fresh: string[] = [];
  let parent = end;
  let calls: readonly string[] = [];
  for (const row of rows) {
    let count = 0;
    const made = mirrorAgyChunkToClaudeLines(JSON.stringify(row), {
      owner,
      initialParentUuid: parent,
      initialPendingToolIds: calls,
      minStepTimestampMs: undefined,
      mcpServerNames: [],
      now: () => new Date().toISOString(),
      uuid: () => {
        count += 1;
        return lineIdOf(`${owner.sessionId}/${String(row.step_index)}/${count}`);
      },
    });
    calls = made.pendingToolIds;
    if (timeOf(row, "created_at") <= covered || ids.has(made.lastUuid ?? undefined)) {
      fresh = [];
      parent = end;
    } else {
      fresh.push(...authored(made.lines, row, note));
      parent = made.lastUuid;
    }
  }
  return fresh;
}

export type { HistoryNote };
export { missingLines };
