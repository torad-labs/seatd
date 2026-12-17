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
 * model step `agy` marked cancelled ends every call open with it, as a Stop does.
 */

const CANCELLED_STATUSES: ReadonlySet<string> = new Set(["CANCELED", "CANCELLED"]);

/** A model step `agy` wrote while a call of an earlier step had no result. */
interface ReplyLawBreach {
  readonly stepIndex: number | undefined;
  readonly openCalls: number;
  /** True when the step is one the translator takes for `agy`'s reply. */
  readonly isReply: boolean;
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
  readonly breaches: ReplyLawBreach[];
}

interface LawWalk {
  readonly tally: ReplyLawTally;
  open: number;
  lastIndex: number | undefined;
}

function createReplyLawTally(): ReplyLawTally {
  return {
    modelSteps: 0,
    replies: 0,
    calls: 0,
    backgrounded: 0,
    resultsInHoles: 0,
    cancellations: 0,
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
    walk.open = 0;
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
}

function readStep(walk: LawWalk, step: WakeupTranscriptStep, status: string): void {
  if (step.kind === "planner") {
    readModelStep(walk, step, status);
  } else if (step.kind === "tool_result" && walk.open > 0) {
    walk.open -= 1;
    if (step.backgroundTaskId !== undefined) {
      walk.tally.backgrounded += 1;
    }
  }
}

/** Checks one `transcript.jsonl` against the law and adds what it found to `tally`. */
function checkReplyLaw(jsonl: string, tally: ReplyLawTally): void {
  const walk: LawWalk = { tally, open: 0, lastIndex: undefined };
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
