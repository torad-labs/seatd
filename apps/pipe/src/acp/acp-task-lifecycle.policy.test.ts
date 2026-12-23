import { expect, test } from "bun:test";
import { wireObject } from "./acp-json.policy.ts";
import {
  type AliasVerdict,
  aliasVerdictOf,
  faceIdOf,
  kindOfCall,
  lifecycleLineOf,
  nextPhaseOf,
  scheduleKindOfCall,
} from "./acp-task-lifecycle.policy.ts";
import type { LifecycleEvent, LifecyclePhase, TaskLifecycle } from "./acp-task-lifecycle.types.ts";

/*
 * The record of one invocation, row by row: where each event takes it, and when a task name may be tied to it. A
 * wrong row here shows a person a task as over while it runs, or ties a task to a call it is not of.
 */

const TRANSITIONS: readonly (readonly [LifecyclePhase, LifecycleEvent, LifecyclePhase])[] = [
  ["foreground", "released", "released"],
  ["foreground", "interrupted", "unconfirmed"],
  ["foreground", "ended", "ended"],
  ["released", "released", "released"],
  ["released", "interrupted", "released"],
  ["released", "ended", "ended"],
  ["unconfirmed", "released", "released"],
  ["unconfirmed", "interrupted", "unconfirmed"],
  ["unconfirmed", "ended", "ended"],
  ["ended", "released", "ended"],
  ["ended", "interrupted", "ended"],
  ["ended", "ended", "ended"],
];

test.each(TRANSITIONS)("an invocation %s that is %s is %s", (phase, event, next) => {
  expect(nextPhaseOf(phase, event)).toBe(next);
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

interface VerdictRow {
  readonly title: string;
  readonly claimant: TaskLifecycle;
  readonly holder?: TaskLifecycle;
  readonly witnessed?: string | "ambiguous";
  readonly launchHolder?: TaskLifecycle;
  readonly isSaidSchedule?: boolean;
  readonly verdict: AliasVerdict;
}

const VERDICTS: readonly VerdictRow[] = [
  { title: "a command no task is tied to takes the name", claimant: invocation(), verdict: { kind: "bind" } },
  {
    title: "a command the witness recorded the name for takes it",
    claimant: invocation(),
    witnessed: "call-a",
    verdict: { kind: "bind" },
  },
  {
    title: "a name two launches claimed is still the call's whose own result gave it",
    claimant: invocation(),
    witnessed: "ambiguous",
    verdict: { kind: "bind" },
  },
  {
    title: "a schedule call takes the name of its task",
    claimant: invocation({ kind: "schedule", owner: "native_schedule" }),
    verdict: { kind: "bind" },
  },
  {
    title: "an invocation that has the name already keeps it",
    claimant: TIED,
    holder: TIED,
    verdict: { kind: "known" },
  },
  {
    title: "a task no call was tied to is taken by the call it is of",
    claimant: invocation(),
    holder: UNTIED,
    verdict: { kind: "adopt" },
  },
  {
    title: "a workflow run leaves a task",
    claimant: invocation({ kind: "workflow", owner: "none" }),
    verdict: { kind: "bind" },
  },
  {
    title: "a tool that is no command leaves no task",
    claimant: invocation({ kind: "tool", owner: "none" }),
    verdict: { kind: "refuse", reason: "not_a_launch" },
  },
  {
    title: "a subagent's call leaves no command task",
    claimant: invocation({ kind: "subagent", owner: "subagent" }),
    verdict: { kind: "refuse", reason: "not_a_launch" },
  },
  {
    title: "an invocation with a task of its own takes no second name",
    claimant: invocation({ alias: "conv/task-3", phase: "released" }),
    verdict: { kind: "refuse", reason: "has_another_alias" },
  },
  {
    title: "an invocation that ended takes no name",
    claimant: invocation({ phase: "ended" }),
    verdict: { kind: "refuse", reason: "already_ended" },
  },
  {
    title: "a name the witness recorded for another call is not this call's",
    claimant: invocation(),
    witnessed: "call-b",
    verdict: { kind: "refuse", reason: "witnessed_for_another" },
  },
  {
    title: "a name recorded with a launch an earlier use of the call's id holds is not the later use's",
    claimant: LATER_USE,
    witnessed: "call-a",
    launchHolder: EARLIER_USE,
    verdict: { kind: "refuse", reason: "witnessed_for_another" },
  },
  {
    title: "a name recorded with the launch the invocation itself holds is its",
    claimant: EARLIER_USE,
    witnessed: "call-a",
    launchHolder: EARLIER_USE,
    verdict: { kind: "bind" },
  },
  {
    title: "a task no call was tied to that holds its name's launch is still taken by the call it is of",
    claimant: invocation(),
    holder: UNTIED_BOUND,
    launchHolder: UNTIED_BOUND,
    verdict: { kind: "adopt" },
  },
  {
    title: "a name another call holds is not taken from it",
    claimant: invocation(),
    holder: OTHER,
    verdict: { kind: "refuse", reason: "held_by_another" },
  },
  {
    title: "a task agy calls a schedule, with no launch recorded for it, is not the command chosen for it",
    claimant: invocation(),
    isSaidSchedule: true,
    verdict: { kind: "refuse", reason: "said_to_be_a_schedule" },
  },
  {
    title: "a task agy calls a schedule is its schedule call's",
    claimant: invocation({ kind: "schedule", owner: "native_schedule" }),
    isSaidSchedule: true,
    verdict: { kind: "bind" },
  },
  {
    title: "a name whose task has ended names no new task",
    claimant: invocation(),
    holder: { ...UNTIED, phase: "ended" },
    verdict: { kind: "refuse", reason: "already_ended" },
  },
];

test.each(VERDICTS)("$title", ({ claimant, holder, witnessed, launchHolder, isSaidSchedule, verdict }) => {
  expect(aliasVerdictOf({ claimant, holder, witnessed, launchHolder, isSaidSchedule })).toEqual(verdict);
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

test("a diagnostic line names the request, the connection, the invocation, its owner and the outcome, and no more", () => {
  const record = invocation({ sequence: 2, faceId: "call-a_r2", alias: "conv/task-9" });
  expect(
    lifecycleLineOf({
      requestId: "req-1",
      generation: "00000000000000000000000000000000.3",
      record,
      outcome: "task_bind",
    }),
  ).toBe(
    "seatd-pipe: task-lifecycle request=req-1 generation=00000000000000000000000000000000.3 task=call-a#2 kind=command owner=launch outcome=task_bind",
  );
  expect(
    lifecycleLineOf({
      generation: "00000000000000000000000000000000.3",
      record: undefined,
      outcome: "backgrounding_refused_no_task",
    }),
  ).toBe(
    "seatd-pipe: task-lifecycle request=- generation=00000000000000000000000000000000.3 task=- kind=- owner=- outcome=backgrounding_refused_no_task",
  );
});
