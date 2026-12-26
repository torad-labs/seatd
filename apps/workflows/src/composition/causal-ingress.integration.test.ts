import { expect, test } from "bun:test";
import { compileReactions, type EvidencePort } from "@seatd/workflow/reactions";
import { replayDirectory } from "../adapters/host-files/workflow-files.adapter.ts";
import { reactions } from "../adapters/sqlite/reactions.sqlite.ts";
import { WorkflowStore } from "../adapters/sqlite/workflows.sqlite.ts";
import type { Observation } from "../run/evidence.policy.ts";
import { type Admission, replay } from "../run/reactions.policy.ts";
import { admission, objective, rules, run } from "./_inspection.ts";

const gate = { id: "unlock", producer: "control", generation: 1, after: [] };
const first: EvidencePort = { id: "head", producer: "sensor", generation: 1, after: [gate.id] };
const second: EvidencePort = { ...first, id: "tail", after: [] };
const reduce = { at: 3, input: { kind: "reduce" } } as const;

function program(requires: EvidencePort[]): Admission {
  const goal = { ...objective, requires };
  return { ...admission, objective: goal, plan: compileReactions("inspection", rules, { objective: goal }) };
}

function record(
  { id, producer, generation }: EvidencePort,
  sequence: number,
  reference = "sample",
): { at: number; input: { kind: "observe"; fact: Observation } } {
  const fact = { id, producer, generation, sequence, version: 1, subject: "sample", reference };
  return { at: 2, input: { kind: "observe", fact: { ...fact, isPositive: true } } };
}

const head = record(first, 1);
const tail = record(second, 2);
const unlock = record(gate, 1);
const allReceived = 3;
const gateConsumed = 4;
const headConsumed = 5;
const tailConsumed = 6;
const cancelled = 7;

test("all source interleavings respect both causality and strict stream order", () => {
  for (const arrivals of [
    [unlock, head, tail],
    [head, unlock, tail],
    [head, tail, unlock],
  ]) {
    using db = new WorkflowStore(":memory:");
    const journal = reactions(db);
    journal.admit(program([gate, first, second]), 1);
    for (const delivery of arrivals) {
      journal.capture(run, delivery);
    }
    for (const revision of [allReceived, gateConsumed, headConsumed]) {
      journal.commit(run, revision, reduce);
    }
    journal.capture(run, { at: 4, input: { kind: "invalidate", reason: "cancelled", version: 1 } });
    journal.capture(run, tail);
    const final = replay(journal.history(run));
    expect(final.frontier?.consumed.map(({ fact }) => fact.id)).toEqual(["unlock", "head", "tail"]);
    expect(final.disposition).toBe("invalidated");
    expect(journal.read(run).revision).toBe(cancelled);
  }
});

test("blocked ingress and independent projection lag survive a lost acknowledgement and restart", () => {
  using dir = replayDirectory();
  const path = `${dir.path}/streams.sqlite`;
  {
    using db = new WorkflowStore(path);
    const writer = reactions(db);
    writer.admit(program([gate, first, second]), 1);
    writer.capture(run, head);
    writer.capture(run, tail);
    expect(() => writer.commit(run, 2, reduce)).toThrow("No ready");
    writer.project(run, "slow", 0);
    writer.project(run, "fast", 2);
  }
  using db = new WorkflowStore(path);
  using peer = new WorkflowStore(path);
  const journal = reactions(db);
  const other = reactions(peer);
  other.capture(run, head);
  expect(journal.cursors(run).sources).toEqual([
    { producer: "sensor", generation: 1, received: 2, consumed: 0 },
  ]);
  other.capture(run, unlock);
  expect(journal.commit(run, 2, reduce)).toBeUndefined();
  journal.commit(run, allReceived, reduce);
  journal.commit(run, gateConsumed, reduce);
  expect(other.cursors(run).sources).toEqual([
    { producer: "sensor", generation: 1, received: 2, consumed: 1 },
    { producer: "control", generation: 1, received: 1, consumed: 1 },
  ]);
  expect(other.project(run, "fast", headConsumed).projections).toEqual([
    { consumer: "fast", through: headConsumed, lag: 0 },
    { consumer: "slow", through: 0, lag: headConsumed },
  ]);
  expect(() => journal.project(run, "fast", gateConsumed)).toThrow("advance");
  expect(() => journal.project(run, "slow", tailConsumed)).toThrow("advance");
  expect(journal.project(run, "fast", headConsumed)).toEqual(other.cursors(run));
  expect(journal.commit(run, headConsumed, reduce)?.phase).toBe("pending");
});

test("gaps, reused positions and changed payloads never advance a source", () => {
  using db = new WorkflowStore(":memory:");
  const journal = reactions(db);
  journal.admit(program([gate, first, second]), 1);
  expect(() => journal.capture(run, tail)).toThrow("gap");
  journal.capture(run, head);
  expect(() => journal.capture(run, record(second, 1))).toThrow("Conflicting");
  expect(() => journal.capture(run, record(first, 1, "changed"))).toThrow("Conflicting");
  expect(journal.read(run).revision).toBe(1);
  journal.capture(run, tail);
  expect(journal.read(run).revision).toBe(2);
});

test("a full blocked source leaves room for its predecessor and regains credit only on consumption", () => {
  using db = new WorkflowStore(":memory:");
  const journal = reactions(db);
  const rest = Array.from({ length: 7 }, (_, index) => ({ ...second, id: `slotId${index}` }));
  journal.admit(program([gate, first, ...rest, second]), 1);
  journal.capture(run, head);
  for (const [index, port] of rest.entries()) {
    journal.capture(run, record(port, index + 2));
  }
  const overflow = rest.length + 2;
  const last = record(second, overflow);
  expect(() => journal.capture(run, last)).toThrow("backpressure");
  journal.capture(run, head);
  journal.capture(run, unlock);
  const fullRevision = 9;
  expect(journal.read(run).revision).toBe(fullRevision);
  journal.commit(run, fullRevision, reduce);
  expect(() => journal.capture(run, last)).toThrow("backpressure");
  journal.commit(run, fullRevision + 1, reduce);
  journal.capture(run, last);
  expect(journal.cursors(run).sources.at(0)).toEqual({
    producer: "sensor",
    generation: 1,
    received: overflow,
    consumed: 1,
  });
});
