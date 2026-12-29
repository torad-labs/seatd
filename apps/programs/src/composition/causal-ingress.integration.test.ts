import { expect, test } from "bun:test";
import { compileReactions, type EvidencePort } from "@seatd/program/reactions";
import { parseSignalSubscription } from "@seatd/signals";
import { MemorySignalStore } from "@seatd/signals/memory";
import { SignalSubscriber } from "@seatd/signals/subscriber";
import type {
  AllocationQuery,
  SubscriptionAddress,
  TapAckRequest,
  TapDeltaPage,
  TapDeltaRequest,
  TapDeltaSource,
} from "@seatd/signals/types";
import { replayDirectory } from "../adapters/host-files/program-files.adapter.ts";
import { verifiedPlan } from "../adapters/sqlite/_verified-plan.ts";
import { ReactionStore } from "../adapters/sqlite/reactions.sqlite.ts";
import { Taps } from "../adapters/sqlite/taps.sqlite.ts";
import { WorkflowStore } from "../adapters/sqlite/workflows.sqlite.ts";
import type { Observation } from "../run/evidence.policy.ts";
import { type Admission, replay } from "../run/reactions.policy.ts";
import { admission, binding, objective, rules, run } from "./_inspection.ts";

const version = 13;
const answeredAt = 4;
const currentHead = { id: "head", producer: "branch", generation: 1, after: [] };
const suite: EvidencePort = { id: "suite", producer: "runner", generation: 1, after: [currentHead.id] };
const profile = {
  id: "results",
  reader: "analyst",
  revision: 1,
  retention: 32,
  fields: [
    "input.kind",
    "action",
    "operation.digest",
    "receipt.version",
    "receipt.application",
    "receipt.outcome",
  ],
};

function results(db: WorkflowStore): SignalSubscriber {
  const taps = new Taps(db);
  const source: TapDeltaSource = {
    deltas({ run: id, ...options }: TapDeltaRequest): Promise<TapDeltaPage> {
      const page = taps.submit({ action: "deltas", id, ...options }, profile.reader);
      return Promise.resolve(JSON.parse(JSON.stringify(page)));
    },
    ack({ run: id, ...options }: TapAckRequest): Promise<{ readonly acknowledged: number }> {
      const reply = taps.submit({ action: "ack", id, ...options }, profile.reader);
      return Promise.resolve(JSON.parse(JSON.stringify(reply)));
    },
  };
  const reader = new SignalSubscriber(source, new MemorySignalStore(), { pageLimit: 2 });
  reader.register(
    parseSignalSubscription({
      run,
      subscriber: profile.id,
      revision: profile.revision,
      fields: profile.fields,
      retention: profile.retention,
      signals: [
        {
          id: "suite",
          source: "receipt",
          action: objective.action,
          field: "receipt.outcome",
          units: "checks",
          values: [{ when: "check.passed", label: "passed" }],
        },
      ],
    }),
  );
  return reader;
}

const gate = { id: "unlock", producer: "control", generation: 1, after: [] };
const first: EvidencePort = { id: "head", producer: "sensor", generation: 1, after: [gate.id] };
const second: EvidencePort = { ...first, id: "tail", after: [] };
const reduce = { at: 3, input: { kind: "reduce" } } as const;

function program(requires: EvidencePort[]): Admission {
  const goal = { ...objective, requires };
  const plan = verifiedPlan(compileReactions("inspection", rules, { objective: goal }));
  return { ...admission, objective: plan.objective, plan };
}

function record(
  { id, producer, generation }: EvidencePort,
  sequence: number,
  reference = "sample",
  inputVersion = 1,
): { at: number; input: { kind: "observe"; fact: Observation } } {
  const fact = { id, producer, generation, sequence, version: inputVersion, subject: "sample", reference };
  return { at: 2, input: { kind: "observe", fact: { ...fact, isPositive: true } } };
}

const changed = record(currentHead, 1, "head:13", version);
const checked = record(suite, 1, "suite:13", version);
const address: SubscriptionAddress = { run, subscriber: profile.id, revision: profile.revision };
const query: AllocationQuery = { ...address, after: 0, limit: profile.retention };

test("either arrival order survives restart after head 13 with one accepted suite and one label", async () => {
  for (const arrivals of [
    [changed, checked],
    [checked, changed],
  ]) {
    using dir = replayDirectory();
    const path = `${dir.path}/heads.sqlite`;
    {
      using db = new WorkflowStore(path);
      const journal = new ReactionStore(db);
      journal.admit({ ...program([currentHead, suite]), version }, 1);
      new Taps(db).submit({ action: "subscribe", id: run, profile }, "host");
      for (const entry of arrivals) {
        journal.capture(run, entry);
      }
      expect(journal.read(run).cut.frontier?.mailbox.map(({ fact }) => fact)).toEqual(
        arrivals.map(({ input }) => input.fact),
      );
      expect(journal.commit(run, 2, reduce)?.frontier?.consumed).toMatchObject([
        { fact: changed.input.fact },
      ]);
    }
    using db = new WorkflowStore(path);
    const journal = new ReactionStore(db);
    const reader = results(db);
    await reader.catchUp(address);
    expect(reader.allocations(query).changes).toHaveLength(0);
    journal.capture(run, changed);
    journal.capture(run, checked);
    const pending = journal.commit(run, journal.read(run).revision, reduce);
    expect(pending?.frontier?.consumed.map(({ fact }) => fact)).toEqual([
      changed.input.fact,
      checked.input.fact,
    ]);
    journal.commit(run, journal.read(run).revision, reduce);
    const dispatch = { at: answeredAt, input: { kind: "dispatch", binding } } as const;
    const request = journal.commit(run, journal.read(run).revision, dispatch)?.request;
    if (!request) {
      throw new Error("Missing suite acceptance");
    }
    expect(request.inputVersion).toBe(version);
    const receipt = { request, application: checked.input.fact.reference, outcome: "check.passed" };
    const answer = { at: answeredAt, input: { kind: "receipt", receipt } } as const;
    journal.commit(run, journal.read(run).revision, answer);
    journal.commit(run, journal.read(run).revision, answer);
    journal.commit(run, journal.read(run).revision, { ...reduce, at: answeredAt });
    const final = replay(journal.history(run));
    expect(final.disposition).toBe("success");
    expect(final.proofs).toMatchObject([{ receipt }]);
    await reader.catchUp(address);
    await reader.catchUp(address);
    const page = reader.allocations(query);
    expect(page.changes).toMatchObject([{ kind: "label", sign: 1, label: "passed", version }]);
    const reopened = results(db);
    await reopened.catchUp(address);
    expect(reopened.allocations(query).changes).toEqual(page.changes);
  }
});

test("a suite without head 13 expires at the evidence deadline and earns no label", async () => {
  using db = new WorkflowStore(":memory:");
  const journal = new ReactionStore(db);
  journal.admit({ ...program([currentHead, suite]), version }, 1);
  new Taps(db).submit({ action: "subscribe", id: run, profile }, "host");
  journal.capture(run, checked);
  expect(() => journal.commit(run, 1, reduce)).toThrow("No ready evidence");
  const { deadline } = journal.read(run).cut;
  journal.commit(run, 1, { at: deadline, input: { kind: "expire" } });
  journal.commit(run, 2, { ...reduce, at: deadline });
  const final = replay(journal.history(run));
  expect(final.disposition).toBe("expired");
  expect(final.request).toBeUndefined();
  const reader = results(db);
  await reader.catchUp(address);
  expect(reader.allocations(query).changes).toHaveLength(0);
});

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
    const journal = new ReactionStore(db);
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
    const writer = new ReactionStore(db);
    writer.admit(program([gate, first, second]), 1);
    writer.capture(run, head);
    writer.capture(run, tail);
    expect(() => writer.commit(run, 2, reduce)).toThrow("No ready");
    writer.project(run, "slow", 0);
    writer.project(run, "fast", 2);
  }
  using db = new WorkflowStore(path);
  using peer = new WorkflowStore(path);
  const journal = new ReactionStore(db);
  const other = new ReactionStore(peer);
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
  const journal = new ReactionStore(db);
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
  const journal = new ReactionStore(db);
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
