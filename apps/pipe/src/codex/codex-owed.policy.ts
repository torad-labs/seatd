import type { JsonRecord } from "../acp/acp.types.ts";
import { handoffPromptOf } from "../acp/acp-handoff.policy.ts";
import { isJsonRecord, parseJsonRecordLine, recordField, stringField } from "../acp/acp-json.policy.ts";
import { lastUuidOfTranscript } from "../acp/acp-transcript.policy.ts";
import type { CodexHandoff } from "./codex.types.ts";

/*
 * What a Codex is owed of the conversation when it opens, and who carries each part: a handoff (a silent turn before
 * the next message's), or the next message's own turn.
 *
 * Who carries a message the person stopped before Codex was given it. The session records it in the Claude
 * transcript where it was said, followed by Claude Code's own mark of a stopped message (`[Request interrupted by
 * user]`), as Claude Code records one. Read from the transcript, the stopped messages at its end, after every turn any
 * model took, are the ones no model has had: the next turn carries them, as the person's own messages marked stopped,
 * and a handoff never does. Everything before them is what a handoff carries. So a stopped message has one carrier at
 * every moment, and a session that resumes the conversation in a new process finds it where it was recorded.
 *
 * The handoff is computed from what the session map says the thread holds, which moves on only when Codex is given
 * something: while a handoff is owed, the thread is said to hold what it held before, and once the handoff is
 * delivered, the transcript through the handoff's last record. So a handoff computed when a Codex reopens covers at
 * least the one still owed, and never replaces it with less.
 */

const STOPPED_MARK = "[Request interrupted by user]";
/** A stopped message is two turn records: the person's message, then the mark. */
const STOPPED_RECORDS = 2;

/** What a transcript holds for Codex: what a handoff may carry, and the stopped messages the next turn carries. */
interface StoppedSplit {
  /** The transcript up to the stopped messages at its end. */
  readonly head: string | undefined;
  /** The last record of `head`: what Codex holds once it has been given `head`. */
  readonly headLastUuid: string | null;
  /** The stopped messages at the transcript's end, in the order the person sent them. */
  readonly stopped: readonly JsonRecord[];
}

/** The line recorded after a message the person stopped before any model was given it. */
function stoppedMarkMessage(): JsonRecord {
  return { role: "user", content: [{ type: "text", text: STOPPED_MARK }] };
}

function textsOf(message: JsonRecord | undefined): readonly string[] | undefined {
  const content = message?.content;
  if (typeof content === "string") {
    return [content];
  }
  if (!Array.isArray(content)) {
    return undefined;
  }
  const blocks = content.filter(isJsonRecord);
  if (blocks.some((block) => stringField(block, "type") !== "text")) {
    return undefined;
  }
  return blocks.map((block) => stringField(block, "text") ?? "");
}

function isStoppedMark(record: JsonRecord): boolean {
  const texts = textsOf(recordField(record, "message"));
  return stringField(record, "type") === "user" && texts?.length === 1 && texts[0] === STOPPED_MARK;
}

/** A message the person wrote: a user line of text only, which no tool result is. */
function isPersonMessage(record: JsonRecord): boolean {
  return (
    stringField(record, "type") === "user" &&
    textsOf(recordField(record, "message")) !== undefined &&
    !isStoppedMark(record)
  );
}

function isTurnRecord(record: JsonRecord | undefined): record is JsonRecord {
  const kind = stringField(record, "type");
  return kind === "user" || kind === "assistant";
}

/** Splits `jsonl` into what a handoff may carry and the stopped messages at its end, which the next turn carries. */
function stoppedSplitOf(jsonl: string | undefined): StoppedSplit {
  if (jsonl === undefined) {
    return { head: undefined, headLastUuid: null, stopped: [] };
  }
  const lines = jsonl.split("\n");
  const turns = lines
    .map((line: string, at: number) => ({ at, record: parseJsonRecordLine(line) }))
    .filter((entry): entry is { readonly at: number; readonly record: JsonRecord } =>
      isTurnRecord(entry.record),
    );
  const stopped: JsonRecord[] = [];
  let cut = lines.length;
  let markAt = turns.length - 1;
  let mark = turns[markAt];
  let said = turns[markAt - 1];
  while (
    mark !== undefined &&
    said !== undefined &&
    isStoppedMark(mark.record) &&
    isPersonMessage(said.record)
  ) {
    stopped.unshift(recordField(said.record, "message") ?? {});
    cut = said.at;
    markAt -= STOPPED_RECORDS;
    mark = turns[markAt];
    said = turns[markAt - 1];
  }
  const head = lines.slice(0, cut).join("\n");
  return { head, headLastUuid: lastUuidOfTranscript(head), stopped };
}

/** Codex still uses the transcript itself to carry any unshown peer turns; it has no separate ACP recovery. */
function codexHandoffOf(
  existing: string | undefined,
  options: {
    readonly resumeId: string | undefined;
    readonly isResumed: boolean;
    readonly lastSyncedUuid: string | null | undefined;
  },
): string | undefined {
  if (options.resumeId !== undefined && !options.isResumed) {
    return handoffPromptOf(existing, { shouldIncludeOwedPeerTurns: true });
  }
  if (options.isResumed && options.lastSyncedUuid !== undefined) {
    return handoffPromptOf(existing, { afterUuid: options.lastSyncedUuid, shouldIncludeOwedPeerTurns: true });
  }
  return undefined;
}

/** What a Codex opening on transcript `existing` is owed, and what the session map says its thread holds. */
interface OwedOnOpen {
  /** The handoff it is owed, if any: computed now, or else the one still owed from before. */
  readonly handoff: CodexHandoff | undefined;
  /** The stopped messages the next turn carries, as a new list. */
  readonly stopped: JsonRecord[];
  /** What its thread holds until the handoff is delivered: what it held before (nothing, for a new thread). */
  readonly held: string | null;
}

function owedOnOpenOf(
  existing: string | undefined,
  options: {
    readonly resumeId: string | undefined;
    readonly isResumed: boolean;
    readonly lastSyncedUuid: string | null | undefined;
  },
  stillOwed: CodexHandoff | undefined,
): OwedOnOpen {
  const split = stoppedSplitOf(existing);
  const text = codexHandoffOf(split.head, options);
  let handoff = stillOwed;
  if (text !== undefined) {
    handoff = { text, through: split.headLastUuid };
  }
  let held = split.headLastUuid;
  if (handoff !== undefined) {
    held = null;
  }
  if (handoff !== undefined && options.isResumed) {
    held = options.lastSyncedUuid ?? null;
  }
  return { handoff, stopped: [...split.stopped], held };
}

export { owedOnOpenOf, STOPPED_MARK, stoppedMarkMessage };
