import { describe, expect, test } from "bun:test";
import { seatNamed } from "#kernel/_seat-names.ts";
import { episodeIdOf } from "#kernel/episode-id.ts";
import type { DoneRepository } from "./done.repository.ts";
import type { DoneRecord, WorkMessageKey } from "./done.types.ts";

const FIRST_AT = 1000;
const LATER_AT = 2000;
const UNRECORDED_RUN = 3;

function recordOf(run: number, result: string): DoneRecord {
  return {
    episode: episodeIdOf(run),
    seat: seatNamed("builder-a"),
    result,
    doneAt: FIRST_AT,
    workId: undefined,
  };
}

/** What every store keeps of the runs' work: current work, clears, restores and keyed recipients. */
function runRestoreContract(make: () => DoneRepository): void {
  test("restores cleared work only when nothing changed the run's work since and no Done was recorded", () => {
    const store = make();
    store.setWork({ episode: episodeIdOf(1), workId: "task-1", setAt: FIRST_AT, messageId: "m-1" });
    store.setWork({ episode: episodeIdOf(2), workId: "other", setAt: FIRST_AT, messageId: "m-2" });
    const firstClear = store.clearWork(episodeIdOf(1));
    if (firstClear === undefined) {
      throw new Error("expected active work to be cleared");
    }
    store.restoreWork(firstClear);
    expect(store.workOf(episodeIdOf(1))).toEqual({
      episode: episodeIdOf(1),
      workId: "task-1",
      setAt: FIRST_AT,
      messageId: "m-1",
    });
    expect(store.clearedWorkOf(episodeIdOf(1))).toBeUndefined();

    // Another clear on the run, even when no active work remains, prevents an earlier clear from restoring.
    const beforeSecondClear = store.clearWork(episodeIdOf(1));
    if (beforeSecondClear === undefined) {
      throw new Error("expected active work to be cleared");
    }
    store.clearWork(episodeIdOf(1));
    store.restoreWork(beforeSecondClear);
    expect(store.workOf(episodeIdOf(1))).toBeUndefined();
    expect(store.clearedWorkOf(episodeIdOf(1))).toBe("task-1");

    // A newer setWork on the run is never rolled back by an older restore.
    store.setWork({ episode: episodeIdOf(1), workId: "task-2", setAt: LATER_AT, messageId: "m-3" });
    const beforeNewWork = store.clearWork(episodeIdOf(1));
    if (beforeNewWork === undefined) {
      throw new Error("expected active work to be cleared");
    }
    store.setWork({ episode: episodeIdOf(1), workId: "task-3", setAt: LATER_AT, messageId: "m-4" });
    store.restoreWork(beforeNewWork);
    expect(store.workOf(episodeIdOf(1))?.workId).toBe("task-3");

    // A recorded Done prevents restoring cleared work.
    const beforeDone = store.clearWork(episodeIdOf(2));
    if (beforeDone === undefined) {
      throw new Error("expected active work to be cleared");
    }
    store.record({ ...recordOf(2, "finished"), workId: undefined });
    store.restoreWork(beforeDone);
    expect(store.workOf(episodeIdOf(2))).toBeUndefined();
    expect(store.clearedWorkOf(episodeIdOf(2))).toBe("other");
  });
}

/** Records one keyed message of a run and its work, as the daemon does when it accepts it. */
function acceptUnder(
  store: DoneRepository,
  message: WorkMessageKey & { readonly run: number; readonly messageId: string },
): void {
  const { recipient, idempotencyKey, messageId } = message;
  const episode = episodeIdOf(message.run);
  store.setWork({ episode, workId: `task-${message.run}`, setAt: FIRST_AT, messageId });
  store.recordKey({ episode, recipients: [recipient], idempotencyKey, messageId });
}

function runKeyContract(make: () => DoneRepository): void {
  test("aliases resolve the earliest accepted message across runs, before and after a rename", () => {
    const store = make();
    const launched = seatNamed("builder-a");
    const renamed = seatNamed("builder-renamed");
    const key = { recipient: launched, idempotencyKey: "shared" };
    expect(store.messageOfKey(key)).toBeUndefined();
    acceptUnder(store, { ...key, run: 1, messageId: "m-1" });
    acceptUnder(store, { ...key, run: 2, messageId: "m-repeat" });
    store.setWork({ episode: episodeIdOf(2), workId: "task-2", setAt: LATER_AT, messageId: "m-next" });
    expect(store.messageOfKey(key)).toBe("m-1");
    expect(store.messageOfKey({ ...key, recipient: renamed })).toBeUndefined();
    expect(store.messageOfKey({ ...key, idempotencyKey: "other" })).toBeUndefined();
    acceptUnder(store, { ...key, recipient: renamed, run: 2, messageId: "m-2" });
    acceptUnder(store, { ...key, idempotencyKey: "other", run: UNRECORDED_RUN, messageId: "m-3" });
    store.recordKey({
      episode: episodeIdOf(1),
      recipients: [launched],
      idempotencyKey: "untagged",
      messageId: "m-untagged",
    });

    store.recordKey({
      episode: episodeIdOf(1),
      recipients: [launched, renamed],
      idempotencyKey: "k-live",
      messageId: "m-live",
    });

    expect(store.messageOfKey({ recipient: renamed, idempotencyKey: "shared" })).toBe("m-2");
    for (const recipient of [launched, renamed]) {
      expect(store.messageOfKey({ recipient, idempotencyKey: "k-live" }), recipient).toBe("m-live");
    }
    store.renameRecipient(episodeIdOf(1), renamed);
    expect(store.messageOfKey({ recipient: renamed, idempotencyKey: "shared" })).toBe("m-1");
    expect(store.messageOfKey({ recipient: launched, idempotencyKey: "shared" })).toBe("m-1");
    expect(store.messageOfKey({ recipient: launched, idempotencyKey: "other" })).toBe("m-3");
    expect(store.messageOfKey({ recipient: renamed, idempotencyKey: "other" })).toBeUndefined();
    expect(store.messageOfKey({ recipient: launched, idempotencyKey: "untagged" })).toBe("m-untagged");
    expect(store.messageOfKey({ recipient: renamed, idempotencyKey: "untagged" })).toBe("m-untagged");

    expect(store.messageOfKey({ recipient: launched, idempotencyKey: "k-live" })).toBe("m-live");
    expect(store.messageOfKey({ recipient: renamed, idempotencyKey: "k-live" })).toBe("m-live");
  });
}

function runWorkContract(label: string, make: () => DoneRepository): void {
  describe(`${label} keeps each run's current work`, () => {
    test("changing and clearing work on a run preserves the other run and each message's own work id", () => {
      const store = make();
      expect(store.workOf(episodeIdOf(1))).toBeUndefined();
      store.setWork({ episode: episodeIdOf(1), workId: "task-1", setAt: FIRST_AT, messageId: "m-1" });
      store.setWork({ episode: episodeIdOf(1), workId: "task-2", setAt: LATER_AT, messageId: "m-2" });
      store.setWork({ episode: episodeIdOf(2), workId: "other", setAt: FIRST_AT, messageId: "m-3" });
      expect(store.workOf(episodeIdOf(1))).toEqual({
        episode: episodeIdOf(1),
        workId: "task-2",
        setAt: LATER_AT,
        messageId: "m-2",
      });
      expect(store.workOf(episodeIdOf(2))?.workId).toBe("other");
      expect(store.workOfMessage("m-1")).toBe("task-1");
      expect(store.workOfMessage("m-2")).toBe("task-2");
      expect(store.workOfMessage("m-none")).toBeUndefined();

      const cleared = store.clearWork(episodeIdOf(1));
      expect(cleared?.work.workId).toBe("task-2");
      expect(store.clearWork(episodeIdOf(1))).toBeUndefined();
      expect(store.clearWork(episodeIdOf(UNRECORDED_RUN))).toBeUndefined();
      expect(store.workOf(episodeIdOf(1))).toBeUndefined();
      expect(store.clearedWorkOf(episodeIdOf(1))).toBe("task-2");
      expect(store.clearedWorkOf(episodeIdOf(UNRECORDED_RUN))).toBeUndefined();
      expect(store.workOf(episodeIdOf(2))?.workId).toBe("other");
      expect(store.clearedWorkOf(episodeIdOf(2))).toBeUndefined();
      expect(store.workOfMessage("m-1")).toBe("task-1");
      expect(store.workOfMessage("m-2")).toBe("task-2");

      store.setWork({ episode: episodeIdOf(1), workId: "task-3", setAt: LATER_AT, messageId: "m-4" });
      expect(store.workOf(episodeIdOf(1))?.workId).toBe("task-3");
      expect(store.clearedWorkOf(episodeIdOf(1))).toBeUndefined();
    });

    runRestoreContract(make);
    runKeyContract(make);
  });
}

/** What every store of the runs' results keeps: one result per run, never replaced, and each run's current work. */
export function runDoneRepositoryContract(label: string, make: () => DoneRepository): void {
  describe(`${label} keeps each run's final result and current work`, () => {
    test("the first receipt is immutable within its run and a later run has its own", () => {
      const store = make();
      const first = { ...recordOf(1, "the answer, with ünïcode and\nnewlines"), workId: "task-7" };
      expect(store.record(first)).toEqual(first);
      expect(store.record({ ...recordOf(1, "a second answer"), doneAt: LATER_AT })).toEqual(first);
      expect(store.get(episodeIdOf(1))).toEqual(first);
      store.record(recordOf(2, "second run"));
      expect(store.get(episodeIdOf(1))).toEqual(first);
      expect(store.get(episodeIdOf(2))?.result).toBe("second run");
      expect(store.get(episodeIdOf(UNRECORDED_RUN))).toBeUndefined();
    });
  });
  runWorkContract(label, make);
}
