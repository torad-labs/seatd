import { expect, test } from "bun:test";
import { wireObject } from "./acp-json.policy.ts";
import {
  aliasVerdictOf,
  faceIdOf,
  kindOfCall,
  nextPhaseOf,
  scheduleKindOfCall,
} from "./acp-task-lifecycle.policy.ts";
import type { LifecycleEvent, LifecyclePhase, TaskLifecycle } from "./acp-task-lifecycle.types.ts";

/*
 * The record of one invocation, row by row: where each event takes it, and when a task name may be tied to it. A
 * wrong row here shows a person a task as over while it runs, or ties a task to a call it is not of.
 */

test("release survives interruption, an end is final and repeated events are idempotent", () => {
  const phases = ["foreground", "released", "unconfirmed", "ended"] as const;
  const transitions = {
    released: ["released", "released", "released", "ended"],
    interrupted: ["unconfirmed", "released", "unconfirmed", "ended"],
    ended: ["ended", "ended", "ended", "ended"],
  } as const satisfies Record<LifecycleEvent, readonly LifecyclePhase[]>;

  for (const [at, phase] of phases.entries()) {
    for (const event of ["released", "interrupted", "ended"] as const) {
      const next = nextPhaseOf(phase, event);
      expect(next, `${phase} -> ${event}`).toBe(transitions[event][at] ?? "ended");
      expect(nextPhaseOf(next, event), `repeated ${event} after ${phase}`).toBe(next);
    }
  }
});

function invocation(over: Partial<TaskLifecycle> = {}): TaskLifecycle {
  return {
    generation: "00000000000000000000000000000000.1",
    callId: "call-a",
    sequence: 1,
    faceId: "call-a",
    kind: "command",
    scheduleKind: undefined,
    hasCall: true,
    owner: "launch",
    phase: "foreground",
    callRowId: undefined,
    taskRowId: undefined,
    alias: undefined,
    isTurnOver: false,
    leave: undefined,
    launch: undefined,
    ...over,
  };
}

const OTHER = invocation({ callId: "call-b", faceId: "call-b", alias: "conv/task-7", phase: "released" });
const UNTIED = invocation({
  callId: "conv/task-7",
  faceId: "conv/task-7",
  hasCall: false,
  alias: "conv/task-7",
});
const TIED = invocation({ alias: "conv/task-7", phase: "released" });
/** The first use of `call-a`, whose turn was interrupted under it: it holds the launch recorded under its id. */
const EARLIER_USE = invocation({ phase: "unconfirmed", launch: "launch-1" });
/** The use of `call-a` that came after it. */
const LATER_USE = invocation({ sequence: 2, faceId: "call-a_r2" });
/** A task known by its own name alone, bound to the launch recorded with that name. */
const UNTIED_BOUND: TaskLifecycle = { ...UNTIED, launch: "launch-1" };

test("only the eligible invocation can bind or adopt a task name, and a repeat keeps its owner", () => {
  const command = invocation();
  const free = { claimant: command, holder: undefined, witnessed: undefined };
  const schedule = invocation({ kind: "schedule", owner: "native_schedule" });
  const witnessed = { witnessed: "call-a", launchHolder: EARLIER_USE };
  for (const [label, claim, decision] of [
    ["command", {}, "bind"],
    ["workflow", { claimant: invocation({ kind: "workflow", owner: "none" }) }, "bind"],
    ["schedule", { claimant: schedule }, "bind"],
    ["ordinary tool", { claimant: invocation({ kind: "tool", owner: "none" }) }, "not_a_launch"],
    ["agent", { claimant: invocation({ kind: "subagent", owner: "subagent" }) }, "not_a_launch"],
    ["schedule reported as command", { isSaidSchedule: true }, "said_to_be_a_schedule"],
    ["matching schedule", { isSaidSchedule: true, claimant: schedule }, "bind"],
    ["same owner", { claimant: TIED, holder: TIED }, "known"],
    [
      "second alias",
      { claimant: invocation({ alias: "conv/task-3", phase: "released" }) },
      "has_another_alias",
    ],
    ["other owner", { holder: OTHER }, "held_by_another"],
    ["ended claimant", { claimant: invocation({ phase: "ended" }) }, "already_ended"],
    ["ended task", { holder: { ...UNTIED, phase: "ended" } }, "already_ended"],
    ["untied", { holder: UNTIED }, "adopt"],
    ["untied with launch", { holder: UNTIED_BOUND, launchHolder: UNTIED_BOUND }, "adopt"],
    ["matching witness", { witnessed: "call-a" }, "bind"],
    ["ambiguous witness", { witnessed: "ambiguous" }, "bind"],
    ["other witness", { witnessed: "call-b" }, "witnessed_for_another"],
    ["same launch", { ...witnessed, claimant: EARLIER_USE }, "bind"],
    ["same id, later launch", { ...witnessed, claimant: LATER_USE }, "witnessed_for_another"],
  ] as const) {
    let expected: ReturnType<typeof aliasVerdictOf>;
    if (decision === "bind" || decision === "adopt" || decision === "known") {
      expected = { kind: decision };
    } else {
      expected = { kind: "refuse", reason: decision };
    }
    expect(aliasVerdictOf({ ...free, ...claim }), label).toEqual(expected);
  }
});

test("a call id keeps its own id the first time and gets one of its own each time it is used again", () => {
  const taken = new Set(["call-a", "call-a_r2"]);
  const isTaken = (id: string): boolean => taken.has(id);
  expect(faceIdOf({ callId: "call-b", sequence: 1 }, isTaken)).toBe("call-b");
  expect(faceIdOf({ callId: "call-b", sequence: 2 }, isTaken)).toBe("call-b_r2");
  // An id already shown to Desktop is never given twice, whatever the count says.
  expect(faceIdOf({ callId: "call-a", sequence: 2 }, isTaken)).toBe("call-a_r3");
});

test("what a call is comes from its name and its card's task, and a schedule's kind from its own arguments", () => {
  const command = {
    taskType: "local_bash",
    description: "Timer: 4m",
    subagentType: undefined,
    isBackgrounded: false,
  };
  const subagent = {
    taskType: "local_agent",
    description: "x",
    subagentType: "general",
    isBackgrounded: true,
  };
  expect(kindOfCall({ name: "run_command" }, { ...command, taskType: "local_bash" })).toBe("command");
  expect(kindOfCall({ name: "invoke_subagent" }, { ...subagent, taskType: "local_agent" })).toBe("subagent");
  expect(kindOfCall({ name: "schedule" }, undefined)).toBe("schedule");
  expect(kindOfCall({ name: "read_file" }, undefined)).toBe("tool");

  const timer = { name: "schedule", rawInput: wireObject([["Prompt", "Check"]]) };
  const cron = {
    name: "schedule",
    rawInput: wireObject([
      ["Prompt", "Check"],
      ["CronExpression", "0 3 * * *"],
    ]),
  };
  expect(scheduleKindOfCall(timer)).toBe("timer");
  expect(scheduleKindOfCall(cron)).toBe("cron");
  // A command that calls itself a cron is no schedule.
  expect(scheduleKindOfCall({ name: "run_command", title: "Cron: 0 3 * * *, Prompt: x" })).toBeUndefined();
});
