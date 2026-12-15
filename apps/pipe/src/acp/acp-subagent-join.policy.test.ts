import { expect, test } from "bun:test";
import {
  type AcknowledgementReading,
  type JoinVerdict,
  joinOf,
  readAcknowledgement,
  type SubagentAcknowledgement,
  type TranscriptScope,
} from "./acp-subagent-join.policy.ts";

/*
 * Which row an acknowledged subagent conversation is attributed to: the join is made on its whole key (the parent
 * conversation, the connection, the step, and the id of the spawn's call) or not at all. Each table below is the
 * policy's own: every row is a case.
 */

const PARENT = "agy-parent-1";
const GENERATION = "00000000000000000000000000000000.2";
const SCOPE: TranscriptScope = { parentConversationId: PARENT, generation: GENERATION };
const SUB_A = "78f13b4c-28da-4c74-94c4-483b1a7c501c";
const SUB_B = "89a24c5d-39eb-4d85-a5d5-594c2b8d612d";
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

/** An acknowledgement the ledger holds: the step it was read at, and the conversation it names. */
interface Held {
  readonly stepIndex: number;
  readonly conversationId: string;
}

const HELD_A: Held = { stepIndex: STEP, conversationId: SUB_A };
const HELD_B: Held = { stepIndex: NEXT_STEP, conversationId: SUB_B };
const ROW_A = { taskId: "sub-a_r2", invocationId: "sub-a" };
const ROW_B = { taskId: "sub-b", invocationId: "sub-b" };

/** The acknowledgements held, the rows that could own them, the drawer's scope, and what they come to. */
const JOINS: readonly (readonly [
  name: string,
  options: Parameters<typeof joinOf>[0],
  verdict: JoinVerdict,
])[] = [
  [
    "one acknowledgement and the one row that could own it are bound, on the whole key",
    { scope: SCOPE, held: [HELD_A], unnamed: [ROW_A] },
    {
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
    },
  ],
  ["no acknowledgement yet waits", { scope: SCOPE, held: [], unnamed: [ROW_A] }, { kind: "waiting" }],
  [
    "fewer acknowledgements than rows wait for the rest",
    { scope: SCOPE, held: [HELD_A], unnamed: [ROW_A, ROW_B] },
    { kind: "waiting" },
  ],
  [
    "spawns made together, each acknowledged, cannot be paired",
    { scope: SCOPE, held: [HELD_A, HELD_B], unnamed: [ROW_A, ROW_B] },
    { kind: "unpaired" },
  ],
  [
    "spawns made together are not paired by the order their acknowledgements were written in",
    { scope: SCOPE, held: [HELD_B, HELD_A], unnamed: [ROW_A, ROW_B] },
    { kind: "unpaired" },
  ],
  [
    "more acknowledgements than rows cannot be paired",
    { scope: SCOPE, held: [HELD_A, HELD_B], unnamed: [ROW_A] },
    { kind: "unpaired" },
  ],
  [
    "a row tied to no call of agy's has no key to be joined on",
    { scope: SCOPE, held: [HELD_A], unnamed: [{ taskId: "sub-a", invocationId: undefined }] },
    { kind: "unpaired" },
  ],
  [
    "a connection with no name has no key to join on",
    { scope: { ...SCOPE, generation: undefined }, held: [HELD_A], unnamed: [ROW_A] },
    { kind: "unpaired" },
  ],
  [
    "a drawer with no conversation has no key to join on",
    { scope: { ...SCOPE, parentConversationId: undefined }, held: [HELD_A], unnamed: [ROW_A] },
    { kind: "unpaired" },
  ],
  [
    "an acknowledgement with no row left to own it is no one's",
    { scope: SCOPE, held: [HELD_A], unnamed: [] },
    { kind: "unowned" },
  ],
  ["nothing held and no row is no one's", { scope: SCOPE, held: [], unnamed: [] }, { kind: "unowned" }],
];

test.each(JOINS)("%s", (_name, options, verdict) => {
  expect(joinOf(options)).toEqual(verdict);
});
