import { expect, test } from "bun:test";
import { signalConsumer } from "./_signal-consumer.ts";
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
const schedule: UseSchedule = {
  sample,
  learner: "line-7",
  recipe: "sort-v2",
  consumer: "trainer",
  uses: ["initial", "planned-reuse"],
};
const delivery: SampleDelivery = {
  sample,
  consumer: schedule.consumer,
  split: "train",
  purpose: "train",
  snapshot: "interrupted",
  view: "original",
};
const resumed: SampleDelivery = { ...delivery, snapshot: "resumed" };
const relabeled: SampleDelivery = { ...resumed, view: "revision-2" };

function planned(store: SqliteSignalStore): [ScheduledUse, ScheduledUse] {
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
    {
      using store = new SqliteSignalStore(path);
      const [{ operation }] = planned(store);
      expect(store.consumption.claim(operation, delivery)).toEqual({ status: "dispatch", operation });
      // The edge commits the operation, then the consumer exits before acknowledging it.
      await Bun.write(trainer, JSON.stringify({ operation, receipt: "published-update" }));
    }
    using reopened = new SqliteSignalStore(path);
    using concurrent = new SqliteSignalStore(path);
    const [{ operation }, reuse] = planned(reopened);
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
  const [{ operation }] = planned(store);
  expect(signalConsumer({ schedule })).toEqual(planned(store));
  expect(() => ledger.plan({ ...schedule, uses: ["initial", "extra"] })).toThrow();
  expect(() => ledger.plan({ ...schedule, consumer: "other" })).toThrow();
  expect(() => ledger.plan({ ...schedule, uses: ["initial", "initial"] })).toThrow();
  expect(() => ledger.plan({ ...schedule, sample: { ...sample, members: ["left"] } })).toThrow();
  expect(() => ledger.confirm(operation, { operation, receipt: "early" })).toThrow();
  for (const rejected of [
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
  const first = consumption.plan({ ...schedule, sample: turn });
  expect(signalConsumer({ schedule: { ...schedule, sample: turn } })).toEqual(first);
  expect(consumption.plan({ ...schedule, sample: turn })).toEqual(first);
  expect(consumption.plan({ ...schedule, sample: turn, learner: "line-8" })).not.toEqual(first);
  expect(consumption.plan({ ...schedule, sample: { ...turn, attempt: "next" } })).not.toEqual(first);
});
