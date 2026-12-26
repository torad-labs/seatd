import { expect, test } from "bun:test";
import type { JsonValue } from "@seatd/protocol/json-value.types";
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
function turn(end: Readonly<Record<string, JsonValue>> = {}): PipeStreamV2Frame[] {
  const opened = { turn: "t", opener: "in" };
  const ended = { ...opened, status: "succeeded", reply: REPLY, contributors: [], unconfirmed: [], ...end };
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
      seq: 5,
      factId: "c",
      fact: "turnEnded",
      parents: ["b"],
      payload: ended,
    },
  ];
}

function replyOf(frames: readonly PipeStreamV2Frame[]): string | undefined {
  const effect = effectOf();
  return frames.map((frame) => turnEvidence(effect, frame, "go")).at(-1);
}

test("a whole reply to the message is the answer, and one that was cut to be recorded is not", () => {
  expect(replyOf(turn())).toBe(REPLY);
  expect(() => replyOf(turn({ isClipped: true }))).toThrow("too long");
});

test("a turn that failed fails its step with what the agent said", () => {
  const failed = turn({ status: "failed", reply: null, detail: "quota reached" });
  expect(() => replyOf(failed)).toThrow("the turn ended as failed: quota reached");
});

test("a prompt of a background subagent or from between turns leaves the turn's reply good, and one of its own does not", () => {
  const prompt = { prompt: "p", native: "n", call: "c", kind: "permission", owner: "writer" };
  const waiting = (agent: Readonly<Record<string, JsonValue>>): PipeStreamV2Frame[] => {
    const frames = turn();
    frames.splice(-1, 0, {
      ...FACT,
      seq: 4,
      factId: "p",
      fact: "promptOpened",
      parents: ["b"],
      payload: { ...prompt, ...agent },
    });
    return frames;
  };
  expect(replyOf(waiting({ agent: "a1" }))).toBe(REPLY);
  expect(replyOf(waiting({ isBetweenTurns: true }))).toBe(REPLY);
  expect(() => replyOf(waiting({}))).toThrow("reply missing entry");
});
