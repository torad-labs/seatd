import type { WakeupTranscriptStep } from "./acp.types.ts";
import { isJsonRecord, numberField, stringField } from "./acp-json.policy.ts";
import { parseWakeupStepsFromChunk } from "./acp-wakeup.policy.ts";

/*
 * The law a Desktop turn on `agy` ends by (`acp-turn-end.service.ts`): `agy` writes its next model step only once
 * every call of the step before has a result, a call it sent to the background included, whose result says so at
 * once. So a reply, a model step with no call, proves nothing of the turn still runs in the foreground. This reads one
 * `transcript.jsonl` the way the translator does (`parseWakeupStepsFromChunk`) and counts every model step written
 * while a call of an earlier step had no result: none may exist.
 *
 * `agy`'s results carry no call id; they are matched by count. A step index `agy` skipped, or a line it left
 * unreadable, may have held a result, so a hole while calls are open is taken as their results, and counted apart. A
 * model step `agy` marked cancelled ends every call open with it, as a Stop does. Both are assumptions, so a result
 * that comes while no call is open is counted: one that contradicts an assumption is counted apart, and one that
 * comes after a reply is a breach, since that reply was written while its call had no result.
 */

const CANCELLED_STATUSES: ReadonlySet<string> = new Set(["CANCELED", "CANCELLED"]);

/** A model step `agy` wrote while a call of an earlier step had no result. */
interface ReplyLawBreach {
  readonly stepIndex: number | undefined;
  readonly openCalls: number;
  /** True when the step is one the translator takes for `agy`'s reply. */
  readonly isReply: boolean;
  /** For a reply shown written early by a result that came after it, the step index of that result. */
  readonly resultIndex?: number | undefined;
}

interface ReplyLawTally {
  /** Model steps written after a call, each checked. */
  modelSteps: number;
  /** Steps the translator takes for `agy`'s reply: standing, with no call. */
  replies: number;
  calls: number;
  /** Results that say their call went on in the background. */
  backgrounded: number;
  /** Results taken to stand in a step index `agy`'s file lacks. */
  resultsInHoles: number;
  /** Model steps `agy` marked cancelled. */
  cancellations: number;
  /** Results that came while no call was open. */
  lateResults: number;
  /** Of those, results a hole or a cancelled step was already assumed to stand for. */
  assumedContradicted: number;
  readonly breaches: ReplyLawBreach[];
}

interface LawWalk {
  readonly tally: ReplyLawTally;
  open: number;
  /** Results assumed, from holes and cancelled steps, that no result has yet contradicted. */
  assumed: number;
  lastIndex: number | undefined;
  /** The reply the walk is past, until a step with calls; a result with no call open after it is its breach. */
  reply: { readonly stepIndex: number | undefined } | undefined;
}

function createReplyLawTally(): ReplyLawTally {
  return {
    modelSteps: 0,
    replies: 0,
    calls: 0,
    backgrounded: 0,
    resultsInHoles: 0,
    cancellations: 0,
    lateResults: 0,
    assumedContradicted: 0,
    breaches: [],
  };
}

/** The step index and status of one line, read as `agy` wrote them; an unreadable line has neither. */
function rawFieldsOf(line: string): { readonly index: number | undefined; readonly status: string } {
  try {
    const record: unknown = JSON.parse(line);
    if (isJsonRecord(record)) {
      return {
        index: numberField(record, "step_index"),
        status: stringField(record, "status")?.toUpperCase() ?? "",
      };
    }
  } catch (error: unknown) {
    if (!(error instanceof SyntaxError)) {
      throw error;
    }
  }
  return { index: undefined, status: "" };
}

/** Step indexes skipped before `index`: steps `agy`'s file lacks, each of which may have been a result. */
function fillHoles(walk: LawWalk, index: number | undefined): void {
  if (index === undefined) {
    return;
  }
  const last = walk.lastIndex;
  walk.lastIndex = index;
  if (last === undefined || index <= last) {
    return;
  }
  const taken = Math.min(walk.open, index - last - 1);
  walk.open -= taken;
  walk.assumed += taken;
  walk.tally.resultsInHoles += taken;
}

function readModelStep(
  walk: LawWalk,
  step: Extract<WakeupTranscriptStep, { readonly kind: "planner" }>,
  status: string,
): void {
  const { tally } = walk;
  if (CANCELLED_STATUSES.has(status)) {
    tally.cancellations += 1;
    walk.assumed += walk.open;
    walk.open = 0;
    walk.reply = undefined;
    return;
  }
  if (step.isDiscarded === true) {
    return;
  }
  const isReply = step.toolCalls.length === 0;
  if (isReply) {
    tally.replies += 1;
  }
  if (tally.calls > 0) {
    tally.modelSteps += 1;
  }
  if (walk.open > 0) {
    tally.breaches.push({ stepIndex: step.stepIndex, openCalls: walk.open, isReply });
  }
  walk.open = step.toolCalls.length;
  tally.calls += step.toolCalls.length;
  walk.reply = undefined;
  if (isReply) {
    walk.reply = { stepIndex: step.stepIndex };
  }
}

/** A result that came while no call was open: it contradicts an assumption, or shows a reply was written early. */
function readLateResult(walk: LawWalk, resultIndex: number | undefined): void {
  const { tally } = walk;
  tally.lateResults += 1;
  if (walk.assumed > 0) {
    walk.assumed -= 1;
    tally.assumedContradicted += 1;
  }
  if (walk.reply !== undefined) {
    tally.breaches.push({ stepIndex: walk.reply.stepIndex, openCalls: 1, isReply: true, resultIndex });
  }
}

function readStep(walk: LawWalk, step: WakeupTranscriptStep, status: string): void {
  if (step.kind === "planner") {
    readModelStep(walk, step, status);
  } else if (step.kind === "tool_result" && walk.open === 0) {
    readLateResult(walk, step.stepIndex);
  } else if (step.kind === "tool_result") {
    walk.open -= 1;
    if (step.backgroundTaskId !== undefined) {
      walk.tally.backgrounded += 1;
    }
  }
}

/** Checks one `transcript.jsonl` against the law and adds what it found to `tally`. */
function checkReplyLaw(jsonl: string, tally: ReplyLawTally): void {
  const walk: LawWalk = { tally, open: 0, assumed: 0, lastIndex: undefined, reply: undefined };
  for (const line of jsonl.split("\n")) {
    if (line.trim().length > 0) {
      const raw = rawFieldsOf(line);
      fillHoles(walk, raw.index);
      for (const step of parseWakeupStepsFromChunk(line)) {
        readStep(walk, step, raw.status);
      }
    }
  }
}

export type { ReplyLawBreach, ReplyLawTally };
export { checkReplyLaw, createReplyLawTally };
