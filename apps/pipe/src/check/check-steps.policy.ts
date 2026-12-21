import { arrayField, isJsonRecord, recordField, stringField } from "../acp/acp-json.policy.ts";
import type { JsonRecord } from "../acp/acp-json.types.ts";
import { normalizeTranscriptArgs } from "../acp/acp-subagent-transcript.policy.ts";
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
  readonly call: JsonRecord;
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
    if (id !== undefined && before === undefined && update?.sessionUpdate === "tool_call") {
      steps.set(id, {
        id,
        call: update,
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

/** Only the very call the planner chose: the tool name and every argument must agree across the two records. */
function choseCall(planner: JsonRecord, step: AgentStep): boolean {
  const calls = arrayField(planner, "tool_calls");
  const [call] = calls;
  const input = recordField(step.call, "rawInput");
  if (calls.length !== 1 || !isJsonRecord(call) || input === undefined || typeof call.name !== "string") {
    return false;
  }
  const args = recordField(call, "args");
  return (
    call.name === step.call.name && args !== undefined && Bun.deepEquals(normalizeTranscriptArgs(args), input)
  );
}

/**
 * A background process may end while the agent is still choosing its wait/status call. That exit is not the
 * boundary at which it can read a message. Use the first call after handover only if its own planner step was
 * already underway at handover, not a later decision. Without that evidence keep the original command's deadline.
 */
function stepAt(
  timeline: readonly Observation[],
  input: { readonly given: number; readonly sameMomentMs: number },
): AgentStep | undefined {
  const steps = stepsOf(timeline);
  const running = stepsRunningAt(steps, input.given).at(-1);
  const next = steps.find((step) => step.startAt > input.given);
  if (running === undefined || next === undefined) {
    return running ?? next;
  }
  const planner = timeline.find(
    (seen) =>
      seen.source === "transcript" && seen.at >= input.given && seen.record.type === "PLANNER_RESPONSE",
  );
  if (planner?.record.status !== "DONE" || Math.abs(planner.at - next.startAt) > input.sameMomentMs) {
    return running;
  }
  const started = Date.parse(stringField(planner.record, "created_at") ?? "");
  if (started >= running.startAt && started <= input.given && choseCall(planner.record, next)) {
    return next;
  }
  return running;
}

export type { AgentStep };
export { stepAt, stepsOf, stepsRunningAt };
