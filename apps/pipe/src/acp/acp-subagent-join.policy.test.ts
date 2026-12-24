import { expect, test } from "bun:test";
import {
  groupsOf,
  type HeldAcknowledgement,
  type JoinVerdict,
  joinOf,
  readAcknowledgement,
  type SpawnCandidate,
  type SubagentAcknowledgement,
  type TranscriptScope,
} from "./acp-subagent-join.policy.ts";

/*
 * Which row an acknowledged subagent conversation is attributed to: the join is made on its whole key (the parent
 * conversation, the connection, the step, and the id of the spawn's call) or not at all, and against the spawns the
 * acknowledgement could be of, ended ones among them.
 */

const PARENT = "agy-parent-1";
const GENERATION = "00000000000000000000000000000000.2";
const SCOPE: TranscriptScope = { parentConversationId: PARENT, generation: GENERATION };
const SUB_A = "78f13b4c-28da-4c74-94c4-483b1a7c501c";
const SUB_B = "89a24c5d-39eb-4d85-a5d5-594c2b8d612d";
const STEP = 7;

const OWN: SubagentAcknowledgement = { ...SCOPE, stepIndex: STEP, conversationId: SUB_A };

test("only a nonnegative integral step with matching parent and generation has an owner", () => {
  const fractionalStep = 1.5;
  for (const stepIndex of [STEP, 0]) {
    expect(readAcknowledgement({ ...OWN, stepIndex }, SCOPE), String(stepIndex)).toEqual({
      kind: "own",
      stepIndex,
    });
  }
  for (const stepIndex of [undefined, fractionalStep, -1]) {
    expect(readAcknowledgement({ ...OWN, stepIndex }, SCOPE), String(stepIndex)).toEqual({
      kind: "incomplete",
    });
  }
  for (const [key, foreign] of [
    ["parentConversationId", "agy-other"],
    ["generation", "00000000000000000000000000000000.1"],
  ] as const) {
    expect(readAcknowledgement({ ...OWN, [key]: foreign }, SCOPE), key).toEqual({ kind: "foreign" });
    expect(readAcknowledgement(OWN, { ...SCOPE, [key]: foreign }), key).toEqual({ kind: "foreign" });
    const acknowledgement = { ...OWN, [key]: undefined };
    const scope = { ...SCOPE, [key]: undefined };
    expect(readAcknowledgement(acknowledgement, SCOPE), key).toEqual({ kind: "incomplete" });
    expect(readAcknowledgement(OWN, scope), key).toEqual({ kind: "incomplete" });
    expect(readAcknowledgement(acknowledgement, scope), key).toEqual({ kind: "incomplete" });
  }
});

const NEXT_STEP = 8;
const LATER_STEP = 9;

const ROW_A: SpawnCandidate = { taskId: "sub-a_r2", invocationId: "sub-a", hasEnded: false };
const ROW_B: SpawnCandidate = { taskId: "sub-b", invocationId: "sub-b", hasEnded: false };
/** A spawn whose row ended with no conversation proven for it. */
const ENDED_A: SpawnCandidate = { taskId: "sub-a_r2", invocationId: undefined, hasEnded: true };
const ENDED_B: SpawnCandidate = { taskId: "sub-b", invocationId: undefined, hasEnded: true };
const ENDED_C: SpawnCandidate = { taskId: "sub-c", invocationId: undefined, hasEnded: true };

/** An acknowledgement of `SUB_A` at `STEP`, and one of `SUB_B` at the next, each held for the spawns given. */
function heldA(...candidates: readonly SpawnCandidate[]): HeldAcknowledgement {
  return { stepIndex: STEP, conversationId: SUB_A, candidates };
}

function heldB(...candidates: readonly SpawnCandidate[]): HeldAcknowledgement {
  return { stepIndex: NEXT_STEP, conversationId: SUB_B, candidates };
}

const BOUND_A: JoinVerdict = {
  kind: "bound",
  join: {
    parentConversationId: PARENT,
    generation: GENERATION,
    stepIndex: STEP,
    // The id agy gave the call, not the face Desktop is shown for a call id used again.
    invocationId: "sub-a",
    conversationId: SUB_A,
    taskId: "sub-a_r2",
  },
};

test("only one complete live key binds; partial groups wait and ambiguous groups cannot pair by order", () => {
  const untied = { taskId: "sub-a", invocationId: undefined, hasEnded: false };
  const waiting = { kind: "waiting" } as const;
  const unpaired = { kind: "unpaired" } as const;
  const unowned = { kind: "unowned" } as const;
  for (const [label, held, expected] of [
    ["empty", [], unowned],
    ["no candidate", [heldA()], unowned],
    ["one live candidate", [heldA(ROW_A)], BOUND_A],
    ["ownerless peer", [heldB(), heldA(ROW_A)], BOUND_A],
    ["one missing answer", [heldA(ROW_A, ROW_B)], waiting],
    ["ended peer", [heldA(ROW_A, ENDED_B)], waiting],
    ["both ended", [heldA(ENDED_A, ENDED_B)], waiting],
    ["earlier ended", [heldB(ENDED_A, ROW_B)], waiting],
    [
      "overlap",
      [heldA(ROW_A), { stepIndex: LATER_STEP, conversationId: SUB_B, candidates: [ROW_A, ROW_B, ENDED_C] }],
      waiting,
    ],
    ["simultaneous", [heldA(ROW_A, ROW_B), heldB(ROW_A, ROW_B)], unpaired],
    ["simultaneous with ended peer", [heldA(ROW_A, ENDED_B), heldB(ROW_A, ENDED_B)], unpaired],
    ["more answers than calls", [heldA(ROW_A), heldB(ROW_A)], unpaired],
    ["lone ended candidate", [heldA(ENDED_A)], unpaired],
    ["no invocation", [heldA(untied)], unpaired],
  ] as const) {
    const orders: (readonly HeldAcknowledgement[])[] = [held];
    if (held.length > 1) {
      orders.push(held.toReversed());
    }
    for (const order of orders) {
      expect(joinOf({ scope: SCOPE, held: order }), `${label}: ${order.map((ack) => ack.stepIndex)}`).toEqual(
        expected,
      );
    }
  }
  for (const key of ["generation", "parentConversationId"] as const) {
    expect(joinOf({ scope: { ...SCOPE, [key]: undefined }, held: [heldA(ROW_A)] }), key).toEqual(unpaired);
  }
});

test("held acknowledgements group by the spawns they share, and one that shares two groups' spawns joins them", () => {
  const rowC: SpawnCandidate = { taskId: "sub-c", invocationId: "sub-c", hasEnded: false };
  const laterC: HeldAcknowledgement = { stepIndex: LATER_STEP, conversationId: SUB_B, candidates: [rowC] };
  for (const [label, held, groups] of [
    ["none held", [], []],
    ["one spawn both could own", [heldA(ROW_A, ROW_B), heldB(ROW_B)], [[STEP, NEXT_STEP]]],
    ["no spawn shared", [heldA(ENDED_A, ENDED_B), laterC], [[STEP], [LATER_STEP]]],
    ["two groups joined", [heldA(ROW_A), laterC, heldB(ROW_A, rowC)], [[STEP, LATER_STEP, NEXT_STEP]]],
    ["no spawn at all", [heldA(), heldB()], [[STEP], [NEXT_STEP]]],
  ] as const) {
    expect(
      groupsOf(held).map((group) => group.map((kept) => kept.stepIndex)),
      label,
    ).toEqual(groups.map((group) => [...group]));
  }
});
