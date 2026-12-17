import { recordField, stringField } from "../acp/acp-json.policy.ts";
import type { Observation } from "./check-timeline.types.ts";

/*
 * The agent's steps, as ACP reports them: a `tool_call` starts one, and a `tool_call_update` with an ending status
 * ends it. An agent reads a message that arrives mid-step when its step ends, as every agent does, so the mid-turn
 * questions measure the read from that end (`check-later.policy.ts`), and a late message names the steps still
 * running (`check-waiting.policy.ts`).
 */

const ENDED_STATUSES: ReadonlySet<string> = new Set(["completed", "failed", "cancelled"]);

/** One step of the agent's, from its start to its end when the timeline shows one. */
interface AgentStep {
  readonly id: string;
  readonly title: string;
  readonly startAt: number;
  readonly endAt: number | undefined;
}

/** Every step the agent reported, in the order they started. */
function stepsOf(timeline: readonly Observation[]): readonly AgentStep[] {
  const steps = new Map<string, AgentStep>();
  const reports = timeline
    .filter((seen) => seen.source === "fromAgent")
    .toSorted((one, other) => one.at - other.at);
  for (const seen of reports) {
    const update = recordField(recordField(seen.record, "params"), "update");
    const id = stringField(update, "toolCallId");
    const before = steps.get(id ?? "");
    if (id !== undefined && before === undefined && stringField(update, "sessionUpdate") === "tool_call") {
      steps.set(id, {
        id,
        title: stringField(update, "title") ?? "a command",
        startAt: seen.at,
        endAt: undefined,
      });
    }
    const current = steps.get(id ?? "");
    if (
      current !== undefined &&
      current.endAt === undefined &&
      ENDED_STATUSES.has(stringField(update, "status") ?? "")
    ) {
      steps.set(current.id, { ...current, endAt: seen.at });
    }
  }
  return [...steps.values()].toSorted((one, other) => one.startAt - other.startAt);
}

/** The steps running at `at`: started by then and not yet ended. */
function stepsRunningAt(steps: readonly AgentStep[], at: number): readonly AgentStep[] {
  return steps.filter((step) => step.startAt <= at && (step.endAt === undefined || step.endAt > at));
}

/**
 * The step the agent was in when a message reached it at `at`: the latest one started and still running, or, when
 * it was between steps choosing its next one, the first it started after. Undefined when it started none.
 */
function stepAt(steps: readonly AgentStep[], at: number): AgentStep | undefined {
  return stepsRunningAt(steps, at).at(-1) ?? steps.find((step) => step.startAt > at);
}

export type { AgentStep };
export { stepAt, stepsOf, stepsRunningAt };
