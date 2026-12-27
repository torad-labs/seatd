import { expect, test } from "bun:test";
import { signalConsumer } from "./_signal-consumer.ts";
import { bindSignals } from "./signal-rules.policy.ts";
import {
  type NativeSample,
  type SampleDelivery,
  type ScheduledUse,
  SqliteSignalStore,
  type TrainerReceipt,
  type UseSchedule,
} from "./signal-store.sqlite.ts";

const sample = {
  producer: "sorting",
  batch: "manifest-2",
  slot: "unit-9",
  attempt: "attempt-1",
  kind: "group",
  group: "siblings",
  members: ["left", "right"],
} as const;
const address = { run: "native", subscriber: "approved", revision: 1 };
const native = bindSignals({ ...address, retention: 32, signals: [] });

function authorize(store: SqliteSignalStore, nativeSample: NativeSample = sample): UseSchedule {
  store.register(native);
  const consumer = "trainer";
  const publication = store.exports.publishNative(address, {
    consumer,
    sample: nativeSample,
    split: "train",
    purpose: "train",
    reference: "manifest",
    revoked: false,
  });
  return {
    publication,
    sample: nativeSample,
    learner: "line-7",
    recipe: "sort-v2",
    consumer,
    uses: ["initial", "planned-reuse"],
  };
}

function input({ sample: nativeSample, publication, consumer }: UseSchedule): SampleDelivery {
  return {
    sample: nativeSample,
    publication,
    consumer,
    split: "train",
    purpose: "train",
    snapshot: "interrupted",
  };
}

function planned(store: SqliteSignalStore, schedule: UseSchedule): [ScheduledUse, ScheduledUse] {
  const [initial, reuse] = store.consumption.plan(schedule);
  if (!(initial && reuse)) {
    throw new Error("Missing scheduled operation");
  }
  return [initial, reuse];
}

async function withLedger(run: (path: string) => Promise<void>): Promise<void> {
  const directory = Bun.spawnSync(["mktemp", "-d", "/tmp/seatd-consumption.XXXXXX"]).stdout.toString().trim();
  if (!directory) {
    throw new Error("Missing temporary directory");
  }
  try {
    await run(`${directory}/consumer.sqlite`);
  } finally {
    Bun.spawnSync(["rm", "-rf", "--", directory]);
  }
}

test("a lost trainer reply survives duplicate exports and relabeling without spending a second use", async () => {
  await withLedger(async (path) => {
    const trainer = Bun.file(`${path}.receipt`);
    let schedule: UseSchedule;
    {
      using store = new SqliteSignalStore(path);
      schedule = authorize(store);
      const [{ operation }] = planned(store, schedule);
      const delivery = input(schedule);
      expect(() => store.consumption.claim(operation, delivery)).toThrow("acknowledged");
      store.exports.acknowledge(schedule.consumer, schedule.publication, "native-approved");
      expect(store.consumption.claim(operation, delivery)).toEqual({ status: "dispatch", operation });
      // The edge commits the operation, then the consumer exits before acknowledging it.
      await Bun.write(trainer, JSON.stringify({ operation, receipt: "published-update" }));
    }
    using reopened = new SqliteSignalStore(path);
    using concurrent = new SqliteSignalStore(path);
    const [{ operation }, reuse] = planned(reopened, schedule);
    const delivery = input(schedule);
    const resumed = { ...delivery, snapshot: "resumed" };
    const relabeled = { ...delivery, snapshot: "relabel" };
    const ledger = reopened.consumption;
    const pending = { status: "reconcile", operation } as const;
    expect(ledger.claim(operation, delivery)).toEqual(pending);
    expect(concurrent.consumption.claim(operation, resumed)).toEqual(pending);
    expect(await ledger.reconcile(operation, () => Promise.resolve(undefined))).toEqual(pending);
    const confirmed = { status: "confirmed", operation, receipt: "published-update" } as const;
    expect(
      await ledger.reconcile(operation, async (): Promise<TrainerReceipt> => await trainer.json()),
    ).toEqual(confirmed);
    expect(ledger.claim(operation, resumed)).toEqual(confirmed);
    expect(ledger.claim(operation, relabeled)).toEqual(confirmed);
    expect(() => ledger.claim(operation, { ...relabeled, publication: "new-view" })).toThrow();
    expect(concurrent.consumption.claim(operation, relabeled)).toEqual(confirmed);
    expect(ledger.confirm(operation, confirmed)).toEqual(confirmed);
    expect(() => ledger.confirm(operation, { operation, receipt: "changed-update" })).toThrow();
    expect(reuse.operation).not.toBe(operation);
    expect(ledger.claim(reuse.operation, resumed)).toEqual({
      status: "dispatch",
      operation: reuse.operation,
    });
    expect(() => ledger.confirm(reuse.operation, confirmed)).toThrow();
    expect(ledger.confirm(reuse.operation, { operation: reuse.operation, receipt: "next-update" })).toEqual({
      status: "confirmed",
      operation: reuse.operation,
      receipt: "next-update",
    });
  });
});

test("only the pinned complete training group and its scheduled consumer can claim a use", () => {
  using store = new SqliteSignalStore(":memory:");
  const ledger = store.consumption;
  const schedule = authorize(store);
  const delivery = input(schedule);
  store.exports.acknowledge(schedule.consumer, schedule.publication, "native-approved");
  const [{ operation }] = planned(store, schedule);
  expect(signalConsumer({ schedule })).toEqual(planned(store, schedule));
  expect(() => ledger.plan({ ...schedule, uses: ["initial", "extra"] })).toThrow();
  expect(() => ledger.plan({ ...schedule, consumer: "other" })).toThrow();
  expect(() => ledger.plan({ ...schedule, uses: ["initial", "initial"] })).toThrow();
  expect(() => ledger.plan({ ...schedule, sample: { ...sample, members: ["left"] } })).toThrow();
  expect(() => ledger.confirm(operation, { operation, receipt: "early" })).toThrow();
  for (const rejected of [
    { ...delivery, publication: "unregistered" },
    { ...delivery, consumer: "other" },
    { ...delivery, purpose: "evaluate" },
    { ...delivery, split: "exam" },
    { ...delivery, sample: { ...sample, attempt: "attempt-2" } },
    { ...delivery, sample: { ...sample, members: ["right"] } },
    { ...delivery, sample: { ...sample, members: ["left", "left"] } },
  ]) {
    expect(() => ledger.claim(operation, rejected)).toThrow();
  }
  expect(ledger.claim(operation, delivery)).toEqual({ status: "dispatch", operation });
});

test("a turn belongs to its physical attempt and learner, not an export snapshot", () => {
  using store = new SqliteSignalStore(":memory:");
  const turn: NativeSample = {
    producer: sample.producer,
    batch: sample.batch,
    slot: sample.slot,
    attempt: sample.attempt,
    kind: "turn",
    turn: "reply",
  };
  const { consumption } = store;
  const schedule = authorize(store, turn);
  const first = consumption.plan(schedule);
  expect(signalConsumer({ schedule: { ...schedule, sample: turn } })).toEqual(first);
  expect(consumption.plan({ ...schedule, sample: turn })).toEqual(first);
  expect(consumption.plan({ ...schedule, sample: turn, learner: "line-8" })).not.toEqual(first);
  expect(consumption.plan({ ...schedule, sample: { ...turn, attempt: "next" } })).not.toEqual(first);
});

test("a different native view cannot retarget an existing schedule; revocation fences future uses", () => {
  using store = new SqliteSignalStore(":memory:");
  const schedule = authorize(store);
  const operations = signalConsumer({ schedule });
  expect(operations).toEqual(planned(store, schedule));
  const [initial] = operations;
  if (!initial) {
    throw new Error("Missing initial operation");
  }
  const { operation } = initial;
  const alternate = { ...native, revision: 2 };
  store.register(alternate);
  const publication = store.exports.publishNative(alternate, {
    sample,
    reference: "manifest",
    consumer: schedule.consumer,
    revoked: false,
    split: "train",
    purpose: "train",
  });
  store.exports.acknowledge(schedule.consumer, publication, "approved");
  expect(() => store.consumption.plan({ ...schedule, publication })).toThrow();
  expect(() => store.consumption.claim(operation, { ...input(schedule), publication })).toThrow();
  store.exports.acknowledge(schedule.consumer, schedule.publication, "original");
  expect(() => store.exports.revoke("other", schedule.publication)).toThrow();
  store.exports.revoke(schedule.consumer, schedule.publication);
  expect(() => store.consumption.claim(operation, input(schedule))).toThrow();
  expect(() => authorize(store)).toThrow();
});

test("a silent pending update does not hold the provider; cancellation cannot replay it after restart", async () => {
  await withLedger(async (path) => {
    const response = Promise.withResolvers<TrainerReceipt | undefined>();
    const cancelled = new AbortController();
    const silence = 3_600_000;
    let now = 0;
    let first: UseSchedule;
    let next: UseSchedule;
    let active: ScheduledUse;
    let later: ScheduledUse;
    let other: ScheduledUse;
    {
      using session = new SqliteSignalStore(path);
      first = authorize(session);
      [active, later] = planned(session, first);
      session.exports.acknowledge(first.consumer, first.publication, "first");
      expect(session.consumption.claim(active.operation, input(first)).status).toBe("dispatch");
      const waiting = session.consumption.reconcile(active.operation, () => response.promise);
      // At the provider boundary a pending lookup supplies no progress for an hour.
      // Independent reader and update clients must still be able to commit.
      now += silence;
      using independent = new SqliteSignalStore(path);
      expect(independent.consumption.claim(active.operation, input(first)).status).toBe("reconcile");
      next = authorize(independent, { ...sample, slot: "independent", attempt: "generation-2" });
      [other] = planned(independent, next);
      independent.exports.acknowledge(next.consumer, next.publication, "second");
      expect(independent.consumption.claim(other.operation, input(next)).status).toBe("dispatch");
      const committed = { operation: other.operation, receipt: "second-committed" };
      expect(independent.consumption.confirm(other.operation, committed).status).toBe("confirmed");
      cancelled.signal.addEventListener(
        "abort",
        () => {
          session.exports.revoke(first.consumer, first.publication);
          response.resolve(undefined);
        },
        { once: true },
      );
      cancelled.abort();
      expect(await waiting).toEqual({ status: "reconcile", operation: active.operation });
    }

    const proof = { operation: other.operation, receipt: "second-committed" };
    using restarted = new SqliteSignalStore(path);
    const { consumption } = restarted;
    expect(() => consumption.claim(later.operation, input(first))).toThrow();
    expect(() => consumption.claim(active.operation, input(first))).toThrow();
    expect(consumption.claim(other.operation, input(next))).toEqual({ status: "confirmed", ...proof });
    await expect(consumption.reconcile(active.operation, () => Promise.resolve(proof))).rejects.toThrow();
    const lookup = (operation: string): Promise<TrainerReceipt> =>
      Promise.resolve({ operation, receipt: `original-at-${now}` });
    expect(await consumption.reconcile(active.operation, lookup)).toEqual({
      status: "confirmed",
      operation: active.operation,
      receipt: `original-at-${silence}`,
    });
  });
});
