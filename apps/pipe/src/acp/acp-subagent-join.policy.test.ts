import { expect, test } from "bun:test";
import {
  type AcknowledgementReading,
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
 * acknowledgement could be of, ended ones among them. Each table below is the policy's own: every row is a case.
 */

const PARENT = "agy-parent-1";
const GENERATION = "00000000000000000000000000000000.2";
const SCOPE: TranscriptScope = { parentConversationId: PARENT, generation: GENERATION };
const SUB_A = "78f13b4c-28da-4c74-94c4-483b1a7c501c";
const SUB_B = "89a24c5d-39eb-4d85-a5d5-594c2b8d612d";
const SUB_C = "9ab35d6e-4afc-4e96-b6e6-6a5d3c9e723e";
const STEP = 7;

const OWN: SubagentAcknowledgement = { ...SCOPE, stepIndex: STEP, conversationId: SUB_A };

/** An acknowledgement, the scope of the drawer it reached, and what it is to that drawer. */
const READINGS: readonly (readonly [
  name: string,
  acknowledgement: SubagentAcknowledgement,
  scope: TranscriptScope,
  reading: AcknowledgementReading,
])[] = [
  [
    "of the drawer's own conversation and connection, at a step",
    OWN,
    SCOPE,
    { kind: "own", stepIndex: STEP },
  ],
  ["at the transcript's first step", { ...OWN, stepIndex: 0 }, SCOPE, { kind: "own", stepIndex: 0 }],
  // Another conversation counts its steps from the start again: the same step there is another spawn's.
  [
    "read from another conversation's transcript",
    { ...OWN, parentConversationId: "agy-other" },
    SCOPE,
    { kind: "foreign" },
  ],
  [
    "read for another connection",
    { ...OWN, generation: "00000000000000000000000000000000.1" },
    SCOPE,
    { kind: "foreign" },
  ],
  ["with no step", { ...OWN, stepIndex: undefined }, SCOPE, { kind: "incomplete" }],
  ["with a step that is no count", { ...OWN, stepIndex: 1.5 }, SCOPE, { kind: "incomplete" }],
  ["with a step before the first", { ...OWN, stepIndex: -1 }, SCOPE, { kind: "incomplete" }],
  [
    "with no conversation it was read from",
    { ...OWN, parentConversationId: undefined },
    SCOPE,
    { kind: "incomplete" },
  ],
  ["with no connection it was read for", { ...OWN, generation: undefined }, SCOPE, { kind: "incomplete" }],
  [
    "reaching a drawer whose connection has no name",
    OWN,
    { ...SCOPE, generation: undefined },
    { kind: "incomplete" },
  ],
  [
    "reaching a drawer with no conversation",
    OWN,
    { ...SCOPE, parentConversationId: undefined },
    { kind: "incomplete" },
  ],
  // Two missing halves are not a match.
  [
    "with no connection, reaching a drawer with none",
    { ...OWN, generation: undefined },
    { ...SCOPE, generation: undefined },
    { kind: "incomplete" },
  ],
];

for (const [name, acknowledgement, scope, reading] of READINGS) {
  test(`an acknowledgement ${name} is ${reading.kind}`, () => {
    expect(readAcknowledgement(acknowledgement, scope)).toEqual(reading);
  });
}

const NEXT_STEP = 8;
const LATER_STEP = 9;

const ROW_A: SpawnCandidate = { taskId: "sub-a_r2", invocationId: "sub-a", hasEnded: false };
const ROW_B: SpawnCandidate = { taskId: "sub-b", invocationId: "sub-b", hasEnded: false };
const ROW_C: SpawnCandidate = { taskId: "sub-c", invocationId: "sub-c", hasEnded: false };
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

/** The acknowledgements held with the spawns each could be of, the drawer's scope, and what they come to. */
const JOINS: readonly (readonly [
  name: string,
  options: Parameters<typeof joinOf>[0],
  verdict: JoinVerdict,
])[] = [
  [
    "one acknowledgement and the one spawn that could own it are bound, on the whole key",
    { scope: SCOPE, held: [heldA(ROW_A)] },
    BOUND_A,
  ],
  [
    "an acknowledgement two spawns could own waits: for the other's, or for agy to name one on its stream",
    { scope: SCOPE, held: [heldA(ROW_A, ROW_B)] },
    { kind: "waiting" },
  ],
  // The row's end is no word on whose the acknowledgement was: the spawn that ended may be the one it is of.
  [
    "an acknowledgement two spawns could own still waits when one of them has ended unnamed",
    { scope: SCOPE, held: [heldA(ROW_A, ENDED_B)] },
    { kind: "waiting" },
  ],
  [
    "an acknowledgement two spawns could own waits when both have ended unnamed: the other's may still be read",
    { scope: SCOPE, held: [heldA(ENDED_A, ENDED_B)] },
    { kind: "waiting" },
  ],
  [
    "an acknowledgement read after a spawn ended unnamed is not the running row's for want of another",
    { scope: SCOPE, held: [heldB(ENDED_A, ROW_B)] },
    { kind: "waiting" },
  ],
  [
    "the acknowledgement left to one spawn, once agy named the other on its stream, is bound to it",
    { scope: SCOPE, held: [heldA(ROW_A)] },
    BOUND_A,
  ],
  [
    "one acknowledgement whose one spawn has ended is that spawn's, and binds no row",
    { scope: SCOPE, held: [heldA(ENDED_A)] },
    { kind: "unpaired" },
  ],
  [
    "spawns made together, each acknowledged, cannot be paired",
    { scope: SCOPE, held: [heldA(ROW_A, ROW_B), heldB(ROW_A, ROW_B)] },
    { kind: "unpaired" },
  ],
  [
    "spawns made together are not paired by the order their acknowledgements were written in",
    { scope: SCOPE, held: [heldB(ROW_A, ROW_B), heldA(ROW_A, ROW_B)] },
    { kind: "unpaired" },
  ],
  [
    "two spawns each acknowledged cannot be paired when one has ended: the running one is not bound by what is left",
    { scope: SCOPE, held: [heldA(ROW_A, ENDED_B), heldB(ROW_A, ENDED_B)] },
    { kind: "unpaired" },
  ],
  [
    "more acknowledgements than spawns cannot be paired",
    { scope: SCOPE, held: [heldA(ROW_A), heldB(ROW_A)] },
    { kind: "unpaired" },
  ],
  [
    "acknowledgements fewer than the spawns any of them could be of wait, whichever each was held with",
    {
      scope: SCOPE,
      held: [
        heldA(ROW_A),
        { stepIndex: LATER_STEP, conversationId: SUB_B, candidates: [ROW_A, ROW_B, ENDED_C] },
      ],
    },
    { kind: "waiting" },
  ],
  [
    "a row tied to no call of agy's has no key to be joined on",
    { scope: SCOPE, held: [heldA({ taskId: "sub-a", invocationId: undefined, hasEnded: false })] },
    { kind: "unpaired" },
  ],
  [
    "a connection with no name has no key to join on",
    { scope: { ...SCOPE, generation: undefined }, held: [heldA(ROW_A)] },
    { kind: "unpaired" },
  ],
  [
    "a drawer with no conversation has no key to join on",
    { scope: { ...SCOPE, parentConversationId: undefined }, held: [heldA(ROW_A)] },
    { kind: "unpaired" },
  ],
  [
    "an acknowledgement with no spawn left that could own it is no one's",
    { scope: SCOPE, held: [heldA()] },
    { kind: "unowned" },
  ],
  [
    "an acknowledgement no spawn could own does not count against the one a spawn could",
    { scope: SCOPE, held: [heldB(), heldA(ROW_A)] },
    BOUND_A,
  ],
  ["nothing held is no one's", { scope: SCOPE, held: [] }, { kind: "unowned" }],
];

test.each(JOINS)("%s", (_name, options, verdict) => {
  expect(joinOf(options)).toEqual(verdict);
});

const LATER_C: HeldAcknowledgement = { stepIndex: LATER_STEP, conversationId: SUB_C, candidates: [ROW_C] };

/** The acknowledgements held, and the groups that share no spawn, by their steps. */
const GROUPS: readonly (readonly [name: string, held: readonly HeldAcknowledgement[], groups: number[][]])[] =
  [
    ["nothing held is no group", [], []],
    [
      "acknowledgements one spawn could own are one group",
      [heldA(ROW_A, ROW_B), heldB(ROW_B)],
      [[STEP, NEXT_STEP]],
    ],
    [
      "an acknowledgement of spawns no other shares is a group of its own",
      [heldA(ENDED_A, ENDED_B), LATER_C],
      [[STEP], [LATER_STEP]],
    ],
    [
      "an acknowledgement that shares a spawn with each of two groups joins them",
      [heldA(ROW_A), LATER_C, heldB(ROW_A, ROW_C)],
      [[STEP, LATER_STEP, NEXT_STEP]],
    ],
    [
      "acknowledgements no spawn could own share nothing: each is a group of its own",
      [heldA(), heldB()],
      [[STEP], [NEXT_STEP]],
    ],
  ];

test.each(GROUPS)("%s", (_name, held, groups) => {
  expect(groupsOf(held).map((group) => group.map((kept) => kept.stepIndex))).toEqual(groups);
});
