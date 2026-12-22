import { expect, test } from "bun:test";
import type { PipeStreamV2Body, PipeStreamV2Frame } from "@seatd/protocol/pipe-stream-v2.types";
import { planOf, running, worker } from "./_fixtures.ts";
import { turnEvidence } from "./acceptance.policy.ts";
import type { Effect, Graph } from "./graph.types.ts";
import { noteSteer, pendingSteer, steer } from "./steer.policy.ts";

const HOST = { kind: "host" } as const;
const LEAD = { kind: "role", role: "lead" } as const;
const ENVELOPE = { generation: 1, catalogRev: 1 } as const;
const FACT = { kind: "fact", evidence: "protocol", ...ENVELOPE } as const;

function working(steers?: readonly string[]): { run: Graph; effect: Effect } {
  const work = worker("done");
  if (work.kind !== "agent") {
    throw new Error("expected a worker");
  }
  const run = running("steered", planOf({ work: { ...work, ...(steers !== undefined && { steers }) } }));
  const [effect] = run.effects;
  if (effect === undefined) {
    throw new Error("missing effect");
  }
  Object.assign(effect, { state: "actuated", seat: "worker", source: "source", generation: 1, child: 1 });
  return { run, effect };
}

/** Plays what the pipe recorded, and gives back the reply the run would accept. */
function play(effect: Effect, bodies: readonly PipeStreamV2Body[]): string | undefined {
  let reply: string | undefined;
  for (const [index, body] of bodies.entries()) {
    const frame: PipeStreamV2Frame = { v: 2, source: "source", child: 1, at: 0, seq: index + 1, ...body };
    reply = turnEvidence(effect, frame) ?? reply;
  }
  return reply;
}

function sent(id: string, text = "brief"): PipeStreamV2Body {
  return { kind: "action", ...ENVELOPE, sender: "worker", actionId: id, action: "input", args: { text } };
}

function joined(input: string, status: string, turn = "t"): PipeStreamV2Body {
  return { ...FACT, fact: "input", factId: `in-${input}`, parents: ["o"], payload: { input, status, turn } };
}

function opened(id: string): PipeStreamV2Body[] {
  return [
    sent(id),
    { ...FACT, fact: "turnOpened", factId: "o", payload: { turn: "t", opener: id } },
    joined(id, "entered"),
  ];
}

function ended(id: string, contributors: readonly string[]): PipeStreamV2Body {
  const payload = {
    turn: "t",
    opener: id,
    status: "succeeded",
    reply: "done",
    contributors,
    unconfirmed: [],
  };
  return { ...FACT, fact: "turnEnded", factId: "end", parents: ["o"], payload };
}

test("only the host and the roles a step names may steer it, and only while its turn runs", () => {
  const at = 1;
  const closed = working();
  expect(() => steer(closed.run, closed.effect.id, { actor: HOST, text: "go", at })).toThrow("does not let");
  const { run, effect } = working(["lead"]);
  const seat = { kind: "seat", seat: "worker", episode: "seat_1" } as const;
  expect(() => steer(run, effect.id, { actor: seat, text: "go", at })).toThrow("does not let");
  expect(() => steer(run, effect.id, { actor: { kind: "role", role: "other" }, text: "go", at })).toThrow();
  expect(() => steer(run, effect.id, { actor: LEAD, text: " ", at })).toThrow("text");
  expect(() => steer(run, effect.id, { actor: LEAD, text: "late", at: effect.deadline })).toThrow(
    "no running",
  );
  steer(run, effect.id, { actor: LEAD, text: "go", at });
  steer(run, effect.id, { actor: HOST, text: "go", at });
  expect(pendingSteer(effect)).toBeUndefined();
  effect.proof.turn = "t";
  const [first, second] = effect.proof.steers ?? [];
  expect(first?.id).not.toBe(second?.id);
  expect(pendingSteer(effect)).toBe(first);
  noteSteer(effect, first?.id ?? "", "entered");
  expect(pendingSteer(effect)).toBe(second);
});

test("a reply shared with an authorized steer is the step's, once the journal shows the steer in its turn", () => {
  const { run, effect } = working([]);
  steer(run, effect.id, { actor: HOST, text: "also this", at: 1 });
  const id = effect.proof.steers?.[0]?.id ?? "";
  const frames = [
    ...opened(effect.id),
    sent(id, "also this"),
    joined(id, "absorbed"),
    ended(effect.id, [id]),
  ];
  expect(play(effect, frames)).toBe("done");
});

test("a foreign, altered or unresolved steer never becomes part of an accepted reply", () => {
  function replyWith(frames: (effect: Effect, id: string) => PipeStreamV2Body[]): () => unknown {
    const { run, effect } = working([]);
    steer(run, effect.id, { actor: HOST, text: "also this", at: 1 });
    return () => play(effect, frames(effect, effect.proof.steers?.[0]?.id ?? ""));
  }
  expect(replyWith((e) => [...opened(e.id), ended(e.id, ["somebody"])])).toThrow("authorized");
  expect(replyWith((e, id) => [...opened(e.id), ended(e.id, [id])])).toThrow("authorized");
  expect(replyWith((e, id) => [...opened(e.id), sent(id, "also this"), ended(e.id, [])])).toThrow(
    "authorized",
  );
  expect(replyWith((e, id) => [...opened(e.id), sent(id, "something else")])).toThrow("does not match");
  const refused = { kind: "outcome", ...ENVELOPE, status: "refused", payload: { sender: "worker" } } as const;
  expect(
    replyWith((e, id) => [
      ...opened(e.id),
      sent(id, "also this"),
      { ...refused, actionId: id },
      ended(e.id, []),
    ])(),
  ).toBe("done");
});
