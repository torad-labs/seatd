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

const ROWS: readonly {
  readonly label: string;
  readonly claim: LaunchClaim;
  readonly owned: LaunchOwnership;
}[] = [
  { label: "nothing is recorded under either name", claim: NOTHING, owned: { kind: "none" } },
  {
    label: "its call's id names one launch, recorded for that call",
    claim: { ...NOTHING, underCall: OWN },
    owned: { kind: "own", token: LAUNCH },
  },
  {
    label: "its task's name finds a launch recorded for its own call",
    claim: { ...NOTHING, underTask: OWN },
    owned: { kind: "own", token: LAUNCH },
  },
  {
    label: "its task's name finds a launch recorded for another call",
    claim: { ...NOTHING, underTask: ANOTHERS },
    owned: REFUSED,
  },
  {
    label: "its task's name finds another call's launch, though its own id names a launch of its own",
    claim: { ...NOTHING, underCall: OWN, underTask: ANOTHERS },
    owned: REFUSED,
  },
  {
    label: "it holds a launch, and its task's name comes to find another call's",
    claim: { ...NOTHING, held: LAUNCH, underTask: ANOTHERS },
    owned: REFUSED,
  },
  {
    label: "what is recorded under its own id was recorded for another call",
    claim: { ...NOTHING, underCall: ANOTHERS },
    owned: { kind: "refused", rival: OTHER_LAUNCH },
  },
  {
    label: "its two names find different launches, each recorded for its call",
    claim: { ...NOTHING, underCall: OWN, underTask: { token: OTHER_LAUNCH, callId: CALL, task: TASK } },
    owned: REFUSED,
  },
  {
    label: "it holds a launch, and its task's name finds another recorded for its call",
    claim: { ...NOTHING, held: OTHER_LAUNCH, underTask: OWN },
    owned: REFUSED,
  },
  {
    label: "two launches claim its task's name",
    claim: { ...NOTHING, underTask: "ambiguous" },
    owned: REFUSED,
  },
  {
    label: "two launches claim its task's name, and it holds one",
    claim: { ...NOTHING, held: LAUNCH, underTask: "ambiguous" },
    owned: REFUSED,
  },
  {
    label: "two launches claim its call's id, and no task's name says which",
    claim: { ...NOTHING, underCall: "ambiguous" },
    owned: { kind: "ambiguous" },
  },
  {
    label: "two launches claim its call's id, and its task's name finds the one recorded for it",
    claim: { ...NOTHING, underCall: "ambiguous", underTask: OWN },
    owned: { kind: "own", token: LAUNCH },
  },
  {
    label: "what is under its call's id cannot be read",
    claim: { ...NOTHING, underCall: "unreadable" },
    owned: { kind: "unknown" },
  },
  {
    label:
      "what is under its call's id cannot be read, though its task's name finds a launch recorded for it",
    claim: { ...NOTHING, underCall: "unreadable", underTask: OWN },
    owned: { kind: "unknown" },
  },
  {
    label: "what is under its task's name cannot be read, though its call's id names a launch",
    claim: { ...NOTHING, underCall: OWN, underTask: "unreadable" },
    owned: { kind: "unknown" },
  },
  {
    label: "it holds a launch, and what is under its task's name cannot be read",
    claim: { ...NOTHING, held: LAUNCH, underTask: "unreadable" },
    owned: { kind: "own", token: LAUNCH },
  },
  {
    label: "it is a task no call was tied to, and its name finds a launch",
    claim: { ...NOTHING, callId: undefined, underTask: OWN },
    owned: { kind: "none" },
  },
  {
    label: "it is a task no call was tied to, and two launches claim its name",
    claim: { ...NOTHING, callId: undefined, underTask: "ambiguous" },
    owned: REFUSED,
  },
  {
    label: "agy named its task, and its call's id finds a launch announced as that task",
    claim: { ...NAMED, underCall: OWN, underTask: OWN },
    owned: { kind: "own", token: LAUNCH },
  },
  {
    label: "agy named its task, and its call's id finds a launch announced as another task: another use's",
    claim: { ...NAMED, underCall: ANOTHER_USES },
    owned: { kind: "none" },
  },
  {
    label: "agy named its task, and its call's id finds a launch announced as no task",
    claim: { ...NAMED, underCall: { token: LAUNCH, callId: CALL, task: undefined } },
    owned: { kind: "none" },
  },
  {
    label: "agy has named no task for it, and its call's id finds a launch announced at any step",
    claim: { ...NOTHING, underCall: ANOTHER_USES },
    owned: { kind: "own", token: OTHER_LAUNCH },
  },
  {
    label: "agy named its task, its call's id finds another use's launch, and its task's name finds its own",
    claim: { ...NAMED, underCall: ANOTHER_USES, underTask: OWN },
    owned: { kind: "own", token: LAUNCH },
  },
  {
    label: "agy named its task, and what its call's id finds was recorded for another call",
    claim: { ...NAMED, underCall: ANOTHERS },
    owned: { kind: "refused", rival: OTHER_LAUNCH },
  },
  {
    label: "it holds a launch, agy named its task, and nothing is under that task's name",
    claim: { ...NAMED, held: LAUNCH },
    owned: { kind: "own", token: LAUNCH },
  },
];

test.each(ROWS)("whose a launch is, when $label", ({ claim, owned }) => {
  expect(launchOwnershipOf(claim)).toEqual(owned);
});
