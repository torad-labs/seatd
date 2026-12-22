import { expect, test } from "bun:test";
import type { PipeStreamV2Frame } from "@seatd/protocol/pipe-stream-v2.types";
import { turnEvidence } from "./acceptance.policy.ts";
import type { Effect } from "./graph.types.ts";

const BASE = { v: 2, source: "src", child: 1, at: 0, catalogRev: 1, generation: 1 } as const;
const FACT = { ...BASE, kind: "fact", evidence: "protocol", revision: "1" } as const;
const REPLY = "x";

function effectOf(): Effect {
  return {
    id: "in",
    activation: 0,
    node: "n",
    attempt: 1,
    fingerprint: "f",
    inputs: [],
    sources: [],
    deadline: 0,
    kind: "agent",
    state: "actuated",
    proof: { prompts: [] },
    source: "src",
    seat: "writer",
    generation: 1,
    child: 1,
  };
}

/** One message, its turn and the turn's end. */
function turn(isClipped: boolean): PipeStreamV2Frame[] {
  const opened = { turn: "t", opener: "in" };
  const ended = { ...opened, status: "succeeded", reply: REPLY, contributors: [], unconfirmed: [] };
  return [
    {
      ...BASE,
      seq: 1,
      kind: "action",
      actionId: "in",
      sender: "writer",
      action: "input",
      args: { text: "go" },
    },
    { ...FACT, seq: 2, factId: "a", fact: "input", payload: { input: "in", status: "entered" } },
    { ...FACT, seq: 3, factId: "b", fact: "turnOpened", parents: ["a"], payload: opened },
    {
      ...FACT,
      seq: 4,
      factId: "c",
      fact: "turnEnded",
      parents: ["b"],
      payload: { ...ended, ...(isClipped && { isClipped }) },
    },
  ];
}

function replyOf(frames: readonly PipeStreamV2Frame[]): string | undefined {
  const effect = effectOf();
  return frames.map((frame) => turnEvidence(effect, frame, "go")).at(-1);
}

test("a whole reply to the message is the answer, and one that was cut to be recorded is not", () => {
  expect(replyOf(turn(false))).toBe(REPLY);
  expect(() => replyOf(turn(true))).toThrow("too long");
});
