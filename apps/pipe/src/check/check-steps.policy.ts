import { arrayField, isJsonRecord, numberField, recordField, stringField } from "../acp/acp-json.policy.ts";
import type { JsonRecord } from "../acp/acp-json.types.ts";
import { normalizeTranscriptArgs } from "../acp/acp-subagent-transcript.policy.ts";
import type { AgentCheck } from "./check-data.types.ts";
import { isRuleRecord } from "./check-events.policy.ts";
import type { Observation } from "./check-timeline.types.ts";

/*
 * The agent's steps, as its transcript records them: a planner's record names the calls it chose and is written as
 * they start, and each call has a record of its own, in the calls' order right after the planner's, written when the
 * call gives the agent back its turn. A command sent to the background gives it back at once, while it still runs.
 * The agent's own output is not read for them: while a background command runs, it holds back every step after that
 * one (agy 1.6.3). A model step that chooses no call, such as a long thought, has only the planner's record, dated
 * when the step started and written when it ended. An agent reads a message that arrives mid-step when its step ends,
 * as every agent does, and records the read before the model step that sees it. So the mid-turn questions measure the
 * read from that end (`check-later.policy.ts`), and a model step recorded before the read is one the agent took
 * without the message (`check-went-on.policy.ts`). A late message names the steps still running
 * (`check-waiting.policy.ts`).
 */

/** One step of the agent's, from its start to its end when the timeline shows one. */
interface AgentStep {
  /** The place in the transcript of the record its end writes. */
  readonly index: number;
  /** The command it runs, the tool it calls, or the type of the record when it calls none. */
  readonly title: string;
  readonly startAt: number;
  readonly endAt: number | undefined;
  /** False for a model step that chose no call: nothing is left for the agent to wait for once it ended. */
  readonly isCall: boolean;
}

function titleOf(call: JsonRecord): string {
  const input = normalizeTranscriptArgs(recordField(call, "args") ?? {});
  return stringField(input, "CommandLine") ?? stringField(call, "name") ?? "a command";
}

/** Every step the agent took, in the order they started. */
function stepsOf(timeline: readonly Observation[]): readonly AgentStep[] {
  const records = timeline.filter((seen) => seen.source === "transcript");
  const writtenAt = new Map(records.map((seen) => [numberField(seen.record, "step_index"), seen.at]));
  return records.flatMap((planner) => {
    const planned = numberField(planner.record, "step_index");
    if (planned === undefined) {
      return [];
    }
    return arrayField(planner.record, "tool_calls")
      .filter(isJsonRecord)
      .map((call, place): AgentStep => {
        const index = planned + 1 + place;
        return {
          index,
          title: titleOf(call),
          startAt: planner.at,
          endAt: writtenAt.get(index),
          isCall: true,
        };
      });
  });
}

/** The first step the agent started from `after` on, or the first whose title holds `text`. */
function firstStep(
  timeline: readonly Observation[],
  input: { readonly after: number; readonly text: string | undefined },
): AgentStep | undefined {
  return stepsOf(timeline).find(
    (step) => step.startAt >= input.after && (input.text === undefined || step.title.includes(input.text)),
  );
}

/** The steps running at `at`: started by then and not yet ended. */
function stepsRunningAt(steps: readonly AgentStep[], at: number): readonly AgentStep[] {
  return steps.filter((step) => step.startAt <= at && (step.endAt === undefined || step.endAt > at));
}

/** One record of the agent's transcript, as the step it tells of. */
interface TranscriptStep {
  readonly index: number;
  readonly type: string;
  /** When the agent says the step started, from its `created_at`. */
  readonly startedAt: number;
  /** When its record was seen, at its end. */
  readonly writtenAt: number;
  readonly hasCalls: boolean;
}

function transcriptStepOf(seen: Observation): TranscriptStep | undefined {
  const { record } = seen;
  const index = numberField(record, "step_index");
  const startedAt = Date.parse(stringField(record, "created_at") ?? "");
  if (seen.source !== "transcript" || index === undefined || Number.isNaN(startedAt)) {
    return undefined;
  }
  return {
    index,
    type: stringField(record, "type") ?? "unnamed",
    startedAt,
    writtenAt: seen.at,
    hasCalls: arrayField(record, "tool_calls").length > 0,
  };
}

/** The steps the agent took, by its transcript: what it was only told is none of them. */
function transcriptSteps(
  timeline: readonly Observation[],
  { notice }: Pick<AgentCheck, "notice">,
): readonly TranscriptStep[] {
  return timeline
    .filter((seen) => notice === undefined || !isRuleRecord(seen.record, notice))
    .map(transcriptStepOf)
    .filter((step): step is TranscriptStep => step !== undefined);
}

/** The steps the agent took by itself: a read is none of them. */
function ownSteps(timeline: readonly Observation[], check: AgentCheck): readonly TranscriptStep[] {
  return transcriptSteps(
    timeline.filter((seen) => !isRuleRecord(seen.record, check.read)),
    check,
  );
}

/** A model step that chose no call, as a step of the agent's. */
function thoughtOf(step: TranscriptStep): AgentStep {
  return {
    index: step.index,
    title: step.type,
    startAt: step.startedAt,
    endAt: step.writtenAt,
    isCall: false,
  };
}

/** The model step the agent was in at `given`, when it chose no call. */
function thoughtAt(
  timeline: readonly Observation[],
  input: { readonly given: number; readonly check: AgentCheck },
): AgentStep | undefined {
  const { given, check } = input;
  const step = ownSteps(timeline, check).find((one) => one.startedAt <= given && one.writtenAt > given);
  if (step === undefined || step.hasCalls) {
    return undefined;
  }
  return thoughtOf(step);
}

/** What the agent's next model step after `step` did: the first call it chose, or the thought it was. */
function stepAfter(
  timeline: readonly Observation[],
  input: { readonly step: AgentStep; readonly check: AgentCheck },
): AgentStep | undefined {
  const calls = stepsOf(timeline);
  const next = ownSteps(timeline, input.check).find(
    (one) => one.index > input.step.index && !calls.some((call) => call.index === one.index),
  );
  if (next === undefined) {
    return undefined;
  }
  return calls.find((call) => call.index === next.index + 1) ?? thoughtOf(next);
}

/**
 * The step a message given at `given` waits behind: the call running then, the model step the agent was in when that
 * chose no call, or else the next call the agent started.
 */
function stepAt(
  timeline: readonly Observation[],
  input: { readonly given: number; readonly check: AgentCheck },
): AgentStep | undefined {
  const steps = stepsOf(timeline);
  return (
    stepsRunningAt(steps, input.given).at(-1) ??
    thoughtAt(timeline, input) ??
    steps.find((step) => step.startAt > input.given)
  );
}

export type { AgentStep, TranscriptStep };
export { firstStep, stepAfter, stepAt, stepsOf, stepsRunningAt, transcriptSteps };
