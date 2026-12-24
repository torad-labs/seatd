import { arrayField, isJsonRecord, numberField, recordField, stringField } from "../acp/acp-json.policy.ts";
import type { JsonRecord } from "../acp/acp-json.types.ts";
import { normalizeTranscriptArgs } from "../acp/acp-subagent-transcript.policy.ts";
import type { Observation } from "./check-timeline.types.ts";

/*
 * The agent's steps, as its transcript records them: a planner's record names the calls it chose and is written as
 * they start, and each call has a record of its own, in the calls' order right after the planner's, written when the
 * call gives the agent back its turn. A command sent to the background gives it back at once, while it still runs.
 * The agent's own output is not read for them: while a background command runs, it holds back every step after that
 * one (agy 1.6.3). An agent reads a message that arrives mid-step when its step ends, as every agent does, so the
 * mid-turn questions measure the read from that end (`check-later.policy.ts`), and a late message names the steps
 * still running (`check-waiting.policy.ts`).
 */

/** One step of the agent's, from its start to its end when the timeline shows one. */
interface AgentStep {
  /** The place in the transcript of the record its end writes. */
  readonly index: number;
  /** The command it runs, or the tool it calls. */
  readonly title: string;
  readonly startAt: number;
  readonly endAt: number | undefined;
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
        return { index, title: titleOf(call), startAt: planner.at, endAt: writtenAt.get(index) };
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

/** The step a message given at `given` waits behind: the one running then, or else the next the agent started. */
function stepAt(timeline: readonly Observation[], given: number): AgentStep | undefined {
  const steps = stepsOf(timeline);
  return stepsRunningAt(steps, given).at(-1) ?? steps.find((step) => step.startAt > given);
}

export type { AgentStep };
export { firstStep, stepAt, stepsOf, stepsRunningAt };
