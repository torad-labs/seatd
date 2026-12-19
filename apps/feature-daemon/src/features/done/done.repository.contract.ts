import { describe, expect, test } from "bun:test";
import type { EpisodeId } from "#kernel/episode-id.ts";
import { parseSeatName, type SeatName } from "#kernel/seat-name.ts";
import type { DoneRepository } from "./done.repository.ts";
import type { DoneRecord } from "./done.types.ts";

function seatNamed(raw: string): SeatName {
  const parsed = parseSeatName(raw);
  if (!parsed.ok) {
    throw new Error(`bad seat name in contract: ${raw}`);
  }
  return parsed.value;
}

function isEpisodeId(value: number): value is EpisodeId {
  return Number.isInteger(value) && value > 0;
}

function episode(value: number): EpisodeId {
  if (!isEpisodeId(value)) {
    throw new Error(`not an episode id: ${value}`);
  }
  return value;
}

const FIRST_AT = 1000;
const LATER_AT = 2000;
const UNRECORDED_RUN = 3;

function recordOf(run: number, result: string): DoneRecord {
  return { episode: episode(run), seat: seatNamed("builder-a"), result, doneAt: FIRST_AT, workId: undefined };
}

/** What every store keeps of the runs' work: current work, clears, restores and keyed recipients. */
function runRestoreContract(make: () => DoneRepository): void {
  test("restores cleared work only when nothing changed the run's work since and no Done was recorded", () => {
    const store = make();
    store.setWork({ episode: episode(1), workId: "task-1", setAt: FIRST_AT, messageId: "m-1" });
    store.setWork({ episode: episode(2), workId: "other", setAt: FIRST_AT, messageId: "m-2" });
    const firstClear = store.clearWork(episode(1));
    if (firstClear === undefined) {
      throw new Error("expected active work to be cleared");
    }
    store.restoreWork(firstClear);
    expect(store.workOf(episode(1))).toEqual({
      episode: episode(1),
      workId: "task-1",
      setAt: FIRST_AT,
      messageId: "m-1",
    });
    expect(store.clearedWorkOf(episode(1))).toBeUndefined();

    // Another clear on the run, even when no active work remains, prevents an earlier clear from restoring.
    const beforeSecondClear = store.clearWork(episode(1));
    if (beforeSecondClear === undefined) {
      throw new Error("expected active work to be cleared");
    }
    store.clearWork(episode(1));
    store.restoreWork(beforeSecondClear);
    expect(store.workOf(episode(1))).toBeUndefined();
    expect(store.clearedWorkOf(episode(1))).toBe("task-1");

    // A newer setWork on the run is never rolled back by an older restore.
    store.setWork({ episode: episode(1), workId: "task-2", setAt: LATER_AT, messageId: "m-3" });
    const beforeNewWork = store.clearWork(episode(1));
    if (beforeNewWork === undefined) {
      throw new Error("expected active work to be cleared");
    }
    store.setWork({ episode: episode(1), workId: "task-3", setAt: LATER_AT, messageId: "m-4" });
    store.restoreWork(beforeNewWork);
    expect(store.workOf(episode(1))?.workId).toBe("task-3");

    // A recorded Done prevents restoring cleared work.
    const beforeDone = store.clearWork(episode(2));
    if (beforeDone === undefined) {
      throw new Error("expected active work to be cleared");
    }
    store.record({ ...recordOf(2, "finished"), workId: undefined });
    store.restoreWork(beforeDone);
    expect(store.workOf(episode(2))).toBeUndefined();
    expect(store.clearedWorkOf(episode(2))).toBe("other");
  });
}

function runKeyContract(make: () => DoneRepository): void {
  test("answers the first message a key was accepted under, across runs, and keeps each address's keys apart", () => {
    const store = make();
    const key = { recipient: seatNamed("builder-a"), idempotencyKey: "k-1" };
    expect(store.messageOfKey(key)).toBeUndefined();
    store.setWork({ episode: episode(1), workId: "task-1", setAt: FIRST_AT, messageId: "m-1" }, key);
    store.setWork({ episode: episode(2), workId: "task-1", setAt: LATER_AT, messageId: "m-2" }, key);
    store.setWork({ episode: episode(2), workId: "task-2", setAt: LATER_AT, messageId: "m-3" });
    expect(store.messageOfKey(key)).toBe("m-1");
    expect(store.messageOfKey({ ...key, recipient: seatNamed("reviewer-b") })).toBeUndefined();
    expect(store.messageOfKey({ ...key, idempotencyKey: "k-2" })).toBeUndefined();
  });

  test("renaming an episode's keyed recipient adds the new alias while preserving the original address and acceptance order", () => {
    const store = make();
    const launched = seatNamed("builder-a");
    const renamed = seatNamed("builder-renamed");
    store.setWork(
      { episode: episode(1), workId: "task-1", setAt: FIRST_AT, messageId: "m-1" },
      { recipient: launched, idempotencyKey: "shared" },
    );
    store.setWork(
      { episode: episode(2), workId: "task-2", setAt: LATER_AT, messageId: "m-2" },
      { recipient: renamed, idempotencyKey: "shared" },
    );
    store.setWork(
      { episode: episode(UNRECORDED_RUN), workId: "task-3", setAt: LATER_AT, messageId: "m-3" },
      { recipient: launched, idempotencyKey: "other" },
    );
    store.recordKey({
      episode: episode(1),
      recipients: [launched],
      idempotencyKey: "untagged",
      messageId: "m-untagged",
    });

    store.renameRecipient(episode(1), renamed);

    expect(store.messageOfKey({ recipient: renamed, idempotencyKey: "shared" })).toBe("m-1");
    expect(store.messageOfKey({ recipient: launched, idempotencyKey: "shared" })).toBe("m-1");
    expect(store.messageOfKey({ recipient: launched, idempotencyKey: "other" })).toBe("m-3");
    expect(store.messageOfKey({ recipient: renamed, idempotencyKey: "other" })).toBeUndefined();
    expect(store.messageOfKey({ recipient: launched, idempotencyKey: "untagged" })).toBe("m-untagged");
    expect(store.messageOfKey({ recipient: renamed, idempotencyKey: "untagged" })).toBe("m-untagged");
  });

  test("recording a key under multiple live aliases answers under each and survives folding idempotently", () => {
    const store = make();
    const launched = seatNamed("builder-a");
    const renamed = seatNamed("builder-renamed");
    store.recordKey({
      episode: episode(1),
      recipients: [launched, renamed],
      idempotencyKey: "k-live",
      messageId: "m-live",
    });

    store.renameRecipient(episode(1), renamed);

    expect(store.messageOfKey({ recipient: launched, idempotencyKey: "k-live" })).toBe("m-live");
    expect(store.messageOfKey({ recipient: renamed, idempotencyKey: "k-live" })).toBe("m-live");
  });
}

function runWorkContract(label: string, make: () => DoneRepository): void {
  describe(`${label} keeps each run's current work`, () => {
    test("keeps a run's latest work, apart from every other run's, and each message's own work id", () => {
      const store = make();
      expect(store.workOf(episode(1))).toBeUndefined();
      store.setWork({ episode: episode(1), workId: "task-1", setAt: FIRST_AT, messageId: "m-1" });
      store.setWork({ episode: episode(1), workId: "task-2", setAt: LATER_AT, messageId: "m-2" });
      store.setWork({ episode: episode(2), workId: "other", setAt: FIRST_AT, messageId: "m-3" });
      expect(store.workOf(episode(1))).toEqual({
        episode: episode(1),
        workId: "task-2",
        setAt: LATER_AT,
        messageId: "m-2",
      });
      expect(store.workOf(episode(2))?.workId).toBe("other");
      expect(store.workOfMessage("m-1")).toBe("task-1");
      expect(store.workOfMessage("m-2")).toBe("task-2");
      expect(store.workOfMessage("m-none")).toBeUndefined();
    });

    test("clears one run's current work, and keeps every other run's and each message's own work id", () => {
      const store = make();
      store.setWork({ episode: episode(1), workId: "task-1", setAt: FIRST_AT, messageId: "m-1" });
      store.setWork({ episode: episode(2), workId: "other", setAt: FIRST_AT, messageId: "m-2" });
      const cleared = store.clearWork(episode(1));
      expect(cleared?.work.workId).toBe("task-1");
      expect(store.clearWork(episode(1))).toBeUndefined();
      expect(store.clearWork(episode(UNRECORDED_RUN))).toBeUndefined();
      expect(store.workOf(episode(1))).toBeUndefined();
      expect(store.clearedWorkOf(episode(1))).toBe("task-1");
      expect(store.clearedWorkOf(episode(UNRECORDED_RUN))).toBeUndefined();
      expect(store.workOf(episode(2))?.workId).toBe("other");
      expect(store.clearedWorkOf(episode(2))).toBeUndefined();
      expect(store.workOfMessage("m-1")).toBe("task-1");

      store.setWork({ episode: episode(1), workId: "task-3", setAt: LATER_AT, messageId: "m-4" });
      expect(store.workOf(episode(1))?.workId).toBe("task-3");
      expect(store.clearedWorkOf(episode(1))).toBeUndefined();
    });

    runRestoreContract(make);
    runKeyContract(make);
  });
}

/** What every store of the runs' results keeps: one result per run, never replaced, and each run's current work. */
export function runDoneRepositoryContract(label: string, make: () => DoneRepository): void {
  describe(`${label} keeps each run's final result and current work`, () => {
    test("keeps a run's first result, answers it to a second record, and never replaces it", () => {
      const store = make();
      const first = { ...recordOf(1, "the answer, with ünïcode and\nnewlines"), workId: "task-7" };
      expect(store.record(first)).toEqual(first);
      expect(store.record({ ...recordOf(1, "a second answer"), doneAt: LATER_AT })).toEqual(first);
      expect(store.get(episode(1))).toEqual(first);
    });

    test("keeps each run's result apart, and has none for a run that recorded none", () => {
      const store = make();
      store.record(recordOf(1, "first run"));
      store.record(recordOf(2, "second run"));
      expect(store.get(episode(1))?.result).toBe("first run");
      expect(store.get(episode(2))?.result).toBe("second run");
      expect(store.get(episode(UNRECORDED_RUN))).toBeUndefined();
    });
  });
  runWorkContract(label, make);
}
