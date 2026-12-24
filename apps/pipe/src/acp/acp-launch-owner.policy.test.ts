import { expect, test } from "bun:test";
import { type LaunchClaim, type LaunchOwnership, launchOwnershipOf } from "./acp-launch-owner.policy.ts";

/*
 * Whose a witnessed launch is, by what is recorded under an invocation's names. A wrong answer here gives one
 * command's Stop to another command: a launch is the invocation's only when the launch's own record names the id
 * `agy` gave that invocation's call, and no name gives a launch by itself. Nor does the call's id by itself, once
 * `agy` has named the invocation's task: the id may be used again, and the launch must have been announced as that
 * task.
 */

const CALL = "call-a";
const OTHER_CALL = "call-b";
const LAUNCH = "00000000-0000-4000-8000-00000000000a";
const OTHER_LAUNCH = "00000000-0000-4000-8000-00000000000b";
const TASK = "conversation-1/task-7";
const OTHER_TASK = "conversation-1/task-8";

/** A launch as the witness records it under a name: its token, the call it was recorded for, the task it was announced as. */
interface Recorded {
  readonly token: string;
  readonly callId: string;
  readonly task: string | undefined;
}

const NOTHING: LaunchClaim = {
  callId: CALL,
  held: undefined,
  underCall: undefined,
  underTask: undefined,
  task: undefined,
};
/** The invocation once `agy` has named its task. */
const NAMED: LaunchClaim = { ...NOTHING, task: TASK };
const OWN: Recorded = { token: LAUNCH, callId: CALL, task: TASK };
const ANOTHERS: Recorded = { token: OTHER_LAUNCH, callId: OTHER_CALL, task: TASK };
/** A launch recorded for the invocation's call id at another step: another use of the id. */
const ANOTHER_USES: Recorded = { token: OTHER_LAUNCH, callId: CALL, task: OTHER_TASK };
const REFUSED: LaunchOwnership = { kind: "refused", rival: undefined };

const OURS: LaunchOwnership = { kind: "own", token: LAUNCH };
const NONE: LaunchOwnership = { kind: "none" };
const UNKNOWN: LaunchOwnership = { kind: "unknown" };
const RIVAL: LaunchOwnership = { kind: "refused", rival: OTHER_LAUNCH };

// The same evidence, first with just the call id and then tied to a task. A task can
// disambiguate a step, but never defeat contrary evidence of who owns the launch.
const EVIDENCE: readonly [string, Partial<LaunchClaim>, LaunchOwnership, LaunchOwnership][] = [
  ["nothing", {}, NONE, NONE],
  ["under call", { underCall: OWN }, OURS, OURS],
  ["under task", { underTask: OWN }, OURS, OURS],
  ["both names agree", { underCall: OWN, underTask: OWN }, OURS, OURS],
  ["held only", { held: LAUNCH }, OURS, OURS],
  ["another step", { underCall: ANOTHER_USES }, { kind: "own", token: OTHER_LAUNCH }, NONE],
  ["no recorded step", { underCall: { ...OWN, task: undefined } }, OURS, NONE],
  ["task resolves another use", { underCall: ANOTHER_USES, underTask: OWN }, REFUSED, OURS],
  [
    "same step, different tokens",
    { underCall: OWN, underTask: { ...OWN, token: OTHER_LAUNCH } },
    REFUSED,
    REFUSED,
  ],
  ["different held token", { held: OTHER_LAUNCH, underTask: OWN }, REFUSED, REFUSED],
  ["rival under call", { underCall: ANOTHERS }, RIVAL, RIVAL],
  ["rival under task", { underTask: ANOTHERS }, REFUSED, REFUSED],
  ["rival task versus our call", { underCall: OWN, underTask: ANOTHERS }, REFUSED, REFUSED],
  ["rival task versus held", { held: LAUNCH, underTask: ANOTHERS }, REFUSED, REFUSED],
  ["ambiguous call", { underCall: "ambiguous" }, { kind: "ambiguous" }, { kind: "ambiguous" }],
  ["task resolves ambiguous call", { underCall: "ambiguous", underTask: OWN }, OURS, OURS],
  ["shared task", { underTask: "ambiguous" }, REFUSED, REFUSED],
  ["holding alone cannot resolve a shared task", { held: LAUNCH, underTask: "ambiguous" }, REFUSED, REFUSED],
  ["matching call resolves a shared step", { underCall: OWN, underTask: "ambiguous" }, REFUSED, OURS],
  ["unreadable call", { underCall: "unreadable" }, UNKNOWN, UNKNOWN],
  ["unreadable call blocks task", { underCall: "unreadable", underTask: OWN }, UNKNOWN, UNKNOWN],
  ["unreadable task blocks call", { underCall: OWN, underTask: "unreadable" }, UNKNOWN, UNKNOWN],
  ["unreadable task preserves binding", { held: LAUNCH, underTask: "unreadable" }, OURS, OURS],
];

test("naming the task narrows a call's claim to a matching step without overriding conflicts", () => {
  for (const [label, evidence, before, after] of EVIDENCE) {
    expect(launchOwnershipOf({ ...NOTHING, ...evidence }), `${label}, unnamed`).toEqual(before);
    expect(launchOwnershipOf({ ...NAMED, ...evidence }), `${label}, named`).toEqual(after);
  }
});

test("a task without a call cannot take a launch, even by a unique name", () => {
  const taskOnly = { ...NOTHING, callId: undefined };
  expect(launchOwnershipOf({ ...taskOnly, underTask: OWN })).toEqual(NONE);
  expect(launchOwnershipOf({ ...taskOnly, underTask: "ambiguous" })).toEqual(REFUSED);
});
