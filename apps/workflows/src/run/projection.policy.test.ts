import { expect, test } from "bun:test";
import type { PipeStreamV2Frame } from "@seatd/protocol/pipe-stream-v2.types";
import { project } from "./projection.policy.ts";

const BASE = { v: 2, source: "src", child: 1, at: 0, seq: 1 } as const;
const FACT = { ...BASE, kind: "fact", catalogRev: 1, generation: 1, evidence: "protocol" } as const;
const SELECT = { facts: ["sample"], interfaces: ["progress@1"] };

test("a workflow projects named and core facts without forwarding unselected frames", () => {
  const sample = { ...FACT, fact: "sample", payload: { value: 1 } };
  const progress = { ...FACT, fact: "progress", payload: { metric: "loss", value: 1 } };
  expect(project(SELECT, sample)).toEqual(sample);
  expect(project(SELECT, progress)).toEqual(progress);
  expect(project({}, progress)).toBeUndefined();
  expect(project(SELECT, { ...sample, fact: "unrelated" })).toBeUndefined();
  expect(() => project(SELECT, { ...progress, payload: {} })).toThrow("invalid core");
  expect(project(SELECT, { ...BASE, kind: "output", descriptor: "stdout", text: "private" })).toBeUndefined();
});

test("failure, prompt and completion evidence survives an empty selector without granting control", () => {
  const prompt = { native: "id", prompt: "p", call: "call", kind: "permission", owner: "worker" };
  const event = project(
    {},
    {
      ...FACT,
      fact: "promptOpened",
      payload: { ...prompt, delegate: "reviewer", capability: "grant" },
    },
  );
  expect(event?.payload).toEqual(prompt);
  const pending = { ...BASE, kind: "outcome", catalogRev: 1, generation: 1, actionId: "a" } as const;
  expect(project({}, { ...pending, status: "uncertain" })).toBeUndefined();
  const frames: PipeStreamV2Frame[] = [
    { ...FACT, fact: "promptSettled", payload: { ...prompt, outcome: "denied" } },
    { ...FACT, fact: "tool", payload: { status: "failed" } },
    {
      ...FACT,
      fact: "turnEnded",
      payload: { turn: "t", status: "failed", opener: null, contributors: [], unconfirmed: [], reply: null },
    },
    { ...BASE, kind: "gap", reason: "stream-incomplete" },
    { ...BASE, kind: "outcome", catalogRev: 1, generation: 1, actionId: "a", status: "refused" },
    {
      ...BASE,
      kind: "process",
      event: "exited",
      pid: 1,
      parentPid: null,
      command: "worker",
      coverage: "partial",
    },
  ];
  expect(frames.map((frame) => project({}, frame)?.fact)).toEqual([
    "promptSettled",
    "tool",
    "turnEnded",
    "failure",
    "actionFailed",
    "processExited",
  ]);
});
