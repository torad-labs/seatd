import { numberField, recordField, stringField } from "../acp/acp-json.policy.ts";
import type { JsonRecord } from "../acp/acp-json.types.ts";
import { echoAt, firstSeen, givenAt, isRuleRecord } from "./check-events.policy.ts";
import { givenMeasure, neverSent } from "./check-later.policy.ts";
import { information, type Judging, measured, sentOf, unanswered } from "./check-measure.policy.ts";
import type { Measure } from "./check-result.types.ts";
import type { Observation, SentMessage } from "./check-timeline.types.ts";
import { seconds } from "./check-waiting.policy.ts";

/*
 * A message the person sends while the agent thinks: given to the agent at once, read by it when the step it is in
 * ends, and shown to Desktop as taken in only then. The step can be a minute of thinking, and its length is never
 * judged. What is judged is the order:
 * - (a) the translator gives the message within `bounds.givenMs` of Desktop's send;
 * - (b) the agent's transcript shows the read as the step after the one it was in: no step it started after the
 *   handover comes before the read. A notice (`check.notice`) is no step of the agent's: what reaches it while it
 *   thinks waits in one queue, so word that a background command ended, come before the message, is written ahead of
 *   it at the same boundary;
 * - (c) the read comes within `bounds.readAfterUpdateMs` of the last thing the agent streamed before it (a thought,
 *   text or a command), the end of the step it waited behind;
 * - (d) Desktop's echo of the message, the `isReplay` user line with its uuid, comes no earlier than the read and
 *   within `bounds.echoMs` after it.
 * The time from the send to the read is shown, with the step the message waited behind.
 *
 * The transcript's `created_at` is in whole seconds and the transcript is written at a step's boundary, so a step
 * counts as started after the handover only when its `created_at` is more than `times.sameMomentMs` past it, and an
 * echo seen up to `times.sameMomentMs` before the read's record is the same moment.
 */

/** What the agent streams as it works (ACP `session/update` kinds): the last of them before a read ends the step. */
const UPDATES: ReadonlySet<string> = new Set(["agent_message_chunk", "agent_thought_chunk", "tool_call"]);
const READ_NEXT = "read at the agent's next step";
const READ_AFTER_UPDATE = "read after the agent's last update";
const SHOWN = "shown to Desktop at the read";
const UNREAD = "the agent had not read the message when the check stopped watching";

interface TranscriptStep {
  readonly index: number;
  readonly type: string;
  /** When the agent says the step started, from its `created_at`. */
  readonly startedAt: number;
}

function stepOf(seen: Observation): TranscriptStep | undefined {
  const index = numberField(seen.record, "step_index");
  const startedAt = Date.parse(stringField(seen.record, "created_at") ?? "");
  if (seen.source !== "transcript" || index === undefined || Number.isNaN(startedAt)) {
    return undefined;
  }
  return { index, type: stringField(seen.record, "type") ?? "unnamed", startedAt };
}

/** The steps the agent took, by its transcript: what it was only told is none of them. */
function transcriptSteps({ timeline, check: { notice } }: Judging): readonly TranscriptStep[] {
  return timeline
    .filter((seen) => notice === undefined || !isRuleRecord(seen.record, notice))
    .map(stepOf)
    .filter((step): step is TranscriptStep => step !== undefined);
}

function readSeen(judging: Judging, later: SentMessage): Observation | undefined {
  return firstSeen(judging.timeline, {
    source: "transcript",
    where: (record: JsonRecord): boolean => isRuleRecord(record, judging.check.read, later.marker),
  });
}

/** A measure judged by the order of what the agent did, not by a time. */
function orderMeasure(fields: Pick<Measure, "ms" | "verdict" | "note">): Measure {
  return {
    name: READ_NEXT,
    isEndSeen: fields.ms !== undefined,
    boundMs: undefined,
    isInformation: false,
    waitingBehind: [],
    ...fields,
  };
}

/** (b) No step the agent started after the handover came before its read of the message. */
function readNext(
  judging: Judging,
  input: { readonly given: number; readonly read: Observation | undefined },
): Measure {
  const { read } = input;
  let readIndex: number | undefined;
  let ms: number | undefined;
  if (read !== undefined) {
    readIndex = numberField(read.record, "step_index");
    ms = read.at - input.given;
  }
  const allowMs = judging.check.times.sameMomentMs;
  const wentOn = transcriptSteps(judging).find(
    (step) => step.startedAt > input.given + allowMs && (readIndex === undefined || step.index < readIndex),
  );
  if (wentOn !== undefined && (read === undefined || readIndex !== undefined)) {
    let then = "and never read it";
    if (read !== undefined) {
      then = "before it read it";
    }
    const note = `the agent started a ${wentOn.type} step ${seconds(wentOn.startedAt - input.given)} after the message was given, ${then}`;
    return orderMeasure({ ms, verdict: "failed", note });
  }
  if (read === undefined) {
    return orderMeasure({ ms, verdict: "unanswered", note: UNREAD });
  }
  if (readIndex === undefined) {
    return orderMeasure({
      ms: undefined,
      verdict: "unanswered",
      note: "the agent's read of it named no step",
    });
  }
  return orderMeasure({ ms, verdict: "passed", note: undefined });
}

function sessionUpdateOf(record: JsonRecord): string {
  return stringField(recordField(recordField(record, "params"), "update"), "sessionUpdate") ?? "";
}

/** (c) From the last thing the agent streamed before the read (or the handover, when later) to the read. */
function readAfterUpdate(
  judging: Judging,
  input: { readonly given: number; readonly read: number | undefined },
): Measure {
  const until = input.read ?? judging.run.endAt;
  const last = judging.timeline.findLast(
    (seen) => seen.source === "fromAgent" && seen.at <= until && UPDATES.has(sessionUpdateOf(seen.record)),
  );
  return measured(judging, {
    name: READ_AFTER_UPDATE,
    start: Math.max(input.given, last?.at ?? input.given),
    end: input.read,
    boundMs: judging.check.bounds.readAfterUpdateMs,
  });
}

/** (d) Desktop's echo of the message: not before the agent's read, and soon after it. */
function shownAtRead(
  judging: Judging,
  input: { readonly later: SentMessage; readonly read: number | undefined },
): Measure {
  const boundMs = judging.check.bounds.echoMs;
  const echo = echoAt(judging.timeline, input.later);
  const { read } = input;
  if (echo !== undefined && (read === undefined || echo < read - judging.check.times.sameMomentMs)) {
    let note = "Desktop was shown the message as taken in, and the agent never read it";
    if (read !== undefined) {
      note = `Desktop was shown the message as taken in ${seconds(read - echo)} before the agent read it`;
    }
    return { ...unanswered(SHOWN, { boundMs, note }), verdict: "failed" };
  }
  if (read === undefined) {
    return unanswered(SHOWN, { boundMs, note: UNREAD });
  }
  let end = echo;
  if (echo !== undefined) {
    end = Math.max(echo, read);
  }
  return measured(judging, { name: SHOWN, start: read, end, boundMs });
}

/** The time from the send to the read, shown with the step the message waited behind. */
function waitedBehind(
  judging: Judging,
  input: { readonly sent: number; readonly read: Observation | undefined },
): Measure {
  const { read } = input;
  let name = "read by the agent";
  let readIndex: number | undefined;
  if (read !== undefined) {
    readIndex = numberField(read.record, "step_index");
  }
  // The step the read came right after: the latest the agent wrote before it.
  const behind = transcriptSteps(judging)
    .filter((step) => readIndex !== undefined && step.index < readIndex)
    .toSorted((one, other) => one.index - other.index)
    .at(-1);
  if (read !== undefined && behind !== undefined) {
    name = `read by the agent, behind its ${behind.type} step of ${seconds(read.at - behind.startedAt)}`;
  }
  return information(judging, { name, start: input.sent, end: read?.at });
}

/** The later message sent while the agent thinks: (a) to (d), and the time to the read for information. */
function waitingLater(judging: Judging, later: SentMessage | undefined): readonly Measure[] {
  const { bounds } = judging.check;
  const sent = sentOf(judging.timeline, later);
  if (later === undefined || sent === undefined) {
    return neverSent(judging, { boundMs: bounds.readAfterUpdateMs });
  }
  const given = givenMeasure(judging, { later, sent });
  const givenAtMs = givenAt(judging.timeline, later);
  if (givenAtMs === undefined) {
    const note = "the message was never given to the agent, so it could not read it";
    return [given, unanswered(READ_AFTER_UPDATE, { boundMs: bounds.readAfterUpdateMs, note })];
  }
  const read = readSeen(judging, later);
  return [
    given,
    readNext(judging, { given: givenAtMs, read }),
    readAfterUpdate(judging, { given: givenAtMs, read: read?.at }),
    shownAtRead(judging, { later, read: read?.at }),
    waitedBehind(judging, { sent, read }),
  ];
}

export { waitingLater };
