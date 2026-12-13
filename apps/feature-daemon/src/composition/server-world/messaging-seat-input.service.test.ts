import { describe, expect, test } from "bun:test";
import type { SubmitFailure, SubmitReceipt } from "#features/submit/submit.service.ts";
import type { Result } from "#kernel/result.ts";
import { builderA, outboxOnDisk, pastes } from "./_messaging-outbox.ts";
import {
  accepted,
  createMessagingWorld,
  cycleFailures,
  type MessagingWorld,
  seatName,
  settle,
} from "./_messaging-world.ts";
import { startUnawaited } from "./_unawaited.ts";

// The messaging service's pump beside seats whose input turn is held by an operator's closed loop, and
// beside the faults the outbox and the terminal can give mid-cycle.

/** An operator's closed loop on a seat: the release that lets the agent draw its paste, and the loop's end. */
interface OperatorLoop {
  release(): void;
  readonly loop: Promise<Result<SubmitReceipt, SubmitFailure>>;
}

/**
 * An operator's closed loop on the seat, through the submit verb: it takes the seat's input turn and
 * keeps it until the agent draws its paste, which waits for the returned release.
 */
async function operatorLoop(world: MessagingWorld, raw: string): Promise<OperatorLoop> {
  const release = world.terminal(raw).holdEcho();
  const loop = world.features.submit.submit(seatName(raw), "the operator's own words");
  await settle();
  return { release, loop };
}

describe("messaging service seat input", () => {
  test("a pump paste waits for the operator's closed loop already in progress on that seat, its row still queued", async () => {
    const world = await createMessagingWorld(["builder-a"]);
    const sent = accepted(world.messaging, { recipient: "builder-a", text: "hello world" });
    const operator = await operatorLoop(world, "builder-a");

    const pumped = world.pump();
    await settle();
    // Nothing is written before the row's turn, so a stop here would leave it for the next daemon to paste.
    expect(world.outbox.get(sent.messageId)?.state).toBe("queued");

    operator.release();
    expect((await operator.loop).ok).toBe(true);
    await pumped;
    expect(world.outbox.get(sent.messageId)?.state).toBe("actuated");
    expect(pastes(world)).toEqual(["builder-a: the operator's own words", "builder-a: host: hello world"]);
  });

  test("another seat's closed loop does not hold a seat's paste back", async () => {
    const world = await createMessagingWorld(["builder-a", "builder-b"]);
    const sent = accepted(world.messaging, { recipient: "builder-a", text: "hello world" });
    const operator = await operatorLoop(world, "builder-b");

    await world.pump();
    expect(world.outbox.get(sent.messageId)?.state).toBe("actuated");

    operator.release();
    expect((await operator.loop).ok).toBe(true);
  });
});

describe("messaging service seat input held by a closed loop", () => {
  test("a seat held by a closed loop holds back only its own messages: another seat's is pasted at once, and the held seat's keep their order", async () => {
    const world = await createMessagingWorld(["builder-a", "builder-b"]);
    const operator = await operatorLoop(world, "builder-a");

    const firstToA = accepted(world.messaging, { recipient: "builder-a", text: "first for a" });
    world.clock.advance(1);
    const toB = accepted(world.messaging, { recipient: "builder-b", text: "only for b" });
    world.clock.advance(1);
    const secondToA = accepted(world.messaging, { recipient: "builder-a", text: "second for a" });
    let isCycleDone = false;
    const pumped = world.pump().then(() => {
      isCycleDone = true;
    });
    await settle();

    expect(pastes(world)).toEqual(["builder-a: the operator's own words", "builder-b: host: only for b"]);
    expect(world.outbox.get(toB.messageId)?.state).toBe("actuated");
    expect(world.outbox.get(firstToA.messageId)?.state).toBe("queued");
    expect(world.outbox.get(secondToA.messageId)?.state).toBe("queued");
    // The cycle is still in flight while builder-a's rows wait, so a quiesce waiting on it waits for them too.
    expect(isCycleDone).toBe(false);

    operator.release();
    await operator.loop;
    await pumped;
    expect(pastes(world)).toEqual([
      "builder-a: the operator's own words",
      "builder-b: host: only for b",
      "builder-a: host: first for a",
      "builder-a: host: second for a",
    ]);
    expect(world.outbox.get(firstToA.messageId)?.state).toBe("actuated");
    expect(world.outbox.get(secondToA.messageId)?.state).toBe("actuated");
  });
});

describe("messaging service seat input over a message that arrives while another seat's paste is in flight", () => {
  test("a message enqueued after a slow paste began is pasted by the next look, while the slow one is still held; one for the same seat waits behind it in order, and nothing is pasted twice", async () => {
    const world = await createMessagingWorld(["builder-a", "builder-b"]);
    const releasePaste = world.terminal("builder-a").holdEcho();

    const slow = accepted(world.messaging, { recipient: "builder-a", text: "slow for a" });
    let isFirstLookDone = false;
    const firstLook = world.pump().then(() => {
      isFirstLookDone = true;
    });
    await settle();
    expect(pastes(world)).toEqual(["builder-a: host: slow for a"]);

    world.clock.advance(1);
    const late = accepted(world.messaging, { recipient: "builder-b", text: "late for b" });
    world.clock.advance(1);
    const behind = accepted(world.messaging, { recipient: "builder-a", text: "behind for a" });
    await world.pump();

    expect(isFirstLookDone).toBe(false);
    expect(world.outbox.get(late.messageId)?.state).toBe("actuated");
    expect(world.outbox.get(behind.messageId)?.state).toBe("queued");
    expect(pastes(world)).toEqual(["builder-a: host: slow for a", "builder-b: host: late for b"]);

    releasePaste();
    await firstLook;
    expect(pastes(world)).toEqual([
      "builder-a: host: slow for a",
      "builder-b: host: late for b",
      "builder-a: host: behind for a",
    ]);
    expect(world.outbox.get(slow.messageId)?.state).toBe("actuated");
    expect(world.outbox.get(behind.messageId)?.state).toBe("actuated");
  });
});

describe("messaging service seat input over a quiesce", () => {
  test("a quiesce that lands while one seat's paste is in flight lets that paste finish and pastes nothing after it on any seat", async () => {
    const world = await createMessagingWorld(["builder-a", "builder-b"]);
    const operator = await operatorLoop(world, "builder-b");
    const releasePaste = world.terminal("builder-a").holdEcho();

    const firstToA = accepted(world.messaging, { recipient: "builder-a", text: "first for a" });
    world.clock.advance(1);
    const secondToA = accepted(world.messaging, { recipient: "builder-a", text: "second for a" });
    world.clock.advance(1);
    const toB = accepted(world.messaging, { recipient: "builder-b", text: "only for b" });
    let isCycleDone = false;
    const pumped = world.pump().then(() => {
      isCycleDone = true;
    });
    await settle();
    expect(pastes(world)).toEqual(["builder-b: the operator's own words", "builder-a: host: first for a"]);

    // The daemon stops being ready, and the bridge starts no paste from then on.
    startUnawaited(world.features.daemon.quiesce());
    expect(world.features.daemon.state().kind).not.toBe("ready");
    operator.release();
    await operator.loop;
    await settle();
    expect(isCycleDone).toBe(false);

    releasePaste();
    await pumped;
    expect(pastes(world)).toEqual(["builder-b: the operator's own words", "builder-a: host: first for a"]);
    expect(world.outbox.get(firstToA.messageId)?.state).toBe("actuated");
    // A paused row is left as the store had it: no hold is stamped, so the next daemon drives it whole.
    for (const row of [secondToA, toB]) {
      expect(world.outbox.get(row.messageId)?.state).toBe("queued");
      expect(world.outbox.get(row.messageId)?.heldAt).toBeUndefined();
    }
  });
});

describe("messaging service seat input over a failing outbox", () => {
  test("a row that cannot advance on one seat does not stop another seat's, and the cycle reports it once every seat is done", async () => {
    const { outbox } = outboxOnDisk((row) => {
      if (row.recipient === builderA) {
        throw new Error("the outbox cannot write builder-a's row");
      }
    });
    const world = await createMessagingWorld(["builder-a", "builder-b"], { openOutbox: () => outbox });
    const toA = accepted(world.messaging, { recipient: "builder-a", text: "for a" });
    const toB = accepted(world.messaging, { recipient: "builder-b", text: "for b" });

    expect(await cycleFailures(world.pump())).toEqual(["the outbox cannot write builder-a's row"]);
    expect(pastes(world)).toEqual(["builder-b: host: for b"]);
    expect(world.outbox.get(toB.messageId)?.state).toBe("actuated");
    expect(world.outbox.get(toA.messageId)?.state).toBe("queued");
  });

  test("a row whose turn fails before its paste is never settled as pasted: it and the rows behind it stay queued, and the next cycle pastes them in order", async () => {
    const disk: { isFailing: boolean } = { isFailing: true };
    const { outbox } = outboxOnDisk(() => {
      if (disk.isFailing) {
        throw new Error("the outbox cannot be written");
      }
    });
    const world = await createMessagingWorld(["builder-a"], { openOutbox: () => outbox });
    const first = accepted(world.messaging, { recipient: "builder-a", text: "first" });
    world.clock.advance(1);
    const second = accepted(world.messaging, { recipient: "builder-a", text: "second" });

    expect(await cycleFailures(world.pump())).toEqual(["the outbox cannot be written"]);
    expect(world.outbox.get(first.messageId)?.state).toBe("queued");
    expect(world.outbox.get(second.messageId)?.state).toBe("queued");
    expect(pastes(world)).toEqual([]);

    disk.isFailing = false;
    await world.pump();
    expect(pastes(world)).toEqual(["builder-a: host: first", "builder-a: host: second"]);
    expect(world.outbox.get(first.messageId)?.state).toBe("actuated");
    expect(world.outbox.get(second.messageId)?.state).toBe("actuated");
  });
});

describe("messaging service seat input while a modal is held", () => {
  test("a held row holds back the newer rows to its seat even when the modal clears between their probes", async () => {
    let world: MessagingWorld | undefined;
    // The modal goes away the moment the older row's hold is written, before a newer row's probe could look.
    const { outbox } = outboxOnDisk((row) => {
      if (row.heldAt !== undefined) {
        world?.terminal("builder-a").clearModal();
      }
    });
    world = await createMessagingWorld(["builder-a"], { openOutbox: () => outbox });
    world.terminal("builder-a").showModal();
    const older = accepted(world.messaging, { recipient: "builder-a", text: "older" });
    world.clock.advance(1);
    const newer = accepted(world.messaging, { recipient: "builder-a", text: "newer" });

    await world.pump();
    expect(pastes(world)).toEqual([]);
    expect(world.outbox.get(older.messageId)?.heldAt).toBeDefined();
    expect(world.outbox.get(newer.messageId)?.state).toBe("queued");

    await world.pump();
    expect(pastes(world)).toEqual(["builder-a: host: older", "builder-a: host: newer"]);
  });
});

describe("receipts when terminal input stops mid-turn", () => {
  test("a named recipient's retained screen cannot confirm a short turn after it exits on Enter", async () => {
    const world = await createMessagingWorld(["builder-a"]);
    const worker = world.features.processOf(builderA);
    world.terminal(builderA).onTurn(() => worker.exit({ code: 0, signal: undefined }));
    const sent = accepted(world.messaging, { recipient: builderA, text: "hi" });

    await world.pump();
    expect(world.outbox.get(sent.messageId)).toMatchObject({ state: "unverifiable", attempts: 1 });
    expect(pastes(world)).toEqual(["builder-a: host: hi"]);
  });

  test("a refused first write fails the row with no paste", async () => {
    const world = await createMessagingWorld(["builder-a"]);
    world.features.launcher.breakWrites(world.terminal("builder-a").pid);
    const sent = accepted(world.messaging, { recipient: "builder-a", text: "hello world" });

    expect(await cycleFailures(world.pump())).toEqual(["memory: the terminal refused the write"]);
    expect(world.outbox.get(sent.messageId)).toMatchObject({
      state: "failed",
      failureReason: "submit threw",
      attempts: 0,
    });
    expect(pastes(world)).toEqual([]);
  });

  test("a refused Enter after the paste leaves the row unverifiable, reports the error and never replays", async () => {
    const world = await createMessagingWorld(["builder-a"]);
    const terminal = world.terminal("builder-a");
    // The terminal closes under the loop once the paste has landed, so its Enter cannot be written.
    terminal.onNextPaste(() => world.features.launcher.breakWrites(terminal.pid));
    const sent = accepted(world.messaging, { recipient: "builder-a", text: "hello world" });

    expect(await cycleFailures(world.pump())).toEqual(["memory: the terminal refused the write"]);
    expect(world.outbox.get(sent.messageId)).toMatchObject({ state: "unverifiable", attempts: 0 });
    expect(world.outbox.get(sent.messageId)?.failureReason).toBeUndefined();

    world.features.launcher.repairWrites(terminal.pid);
    const typedBefore = world.typed("builder-a");
    await world.pump();
    expect(pastes(world)).toEqual(["builder-a: host: hello world"]);
    expect(world.typed("builder-a")).toBe(typedBefore);
  });
});
