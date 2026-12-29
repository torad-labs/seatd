import { expect, test } from "bun:test";
import { createMemoryLogger } from "@seatd/host/logger.memory";
import { createManualClock } from "@seatd/host/manual-clock.memory";
import { seatNamed } from "#kernel/_seat-names.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import { endedWith, messageFor } from "./_turn-inbox-contract-fixtures.ts";
import { digestOf } from "./_turn-queue-world.ts";
import { unwatchedInput } from "./_unwatched-input.ts";
import { createInboxFolderMemory } from "./inbox-folder.memory.ts";
import { createInboxListenerMemory } from "./inbox-listener.memory.ts";
import { createInboxRuntime } from "./inbox-runtime.service.ts";
import type { InboxSeat } from "./inbox-seats.port.ts";
import { createPipeSessionMemory } from "./pipe-session.memory.ts";
import { createTurnEntryMemory } from "./turn-entry.memory.ts";
import { createTurnInboxRepositoryMemory } from "./turn-inbox.repository.memory.ts";
import { TURN_INBOX_KEPT_MS } from "./turn-inbox.types.ts";

const TICK_MS = 1000;
const HOUR_MS = 3_600_000;

function rig(
  startMs = 0,
  inbox = createTurnInboxRepositoryMemory(),
): {
  readonly builder: SeatName;
  readonly clock: ReturnType<typeof createManualClock>;
  readonly folder: ReturnType<typeof createInboxFolderMemory>;
  readonly inbox: ReturnType<typeof createTurnInboxRepositoryMemory>;
  readonly runtime: ReturnType<typeof createInboxRuntime>;
  ready(): void;
} {
  const clock = createManualClock(startMs);
  const folder = createInboxFolderMemory({ root: "/run/seatd" });
  const listener = createInboxListenerMemory();
  const builder = seatNamed("builder");
  let isReady = false;
  let nextSeq = 1;

  const entry = createTurnEntryMemory();
  entry.setBox("a draft");
  const runtime = createInboxRuntime({
    watchInput: unwatchedInput,
    changes: () => (): void => undefined,
    seats: {
      list: (): readonly InboxSeat[] => [
        { key: builder, run: 1, names: [builder], canTakeTurns: true, isPipe: false },
      ],
      runOf: (): number => 1,
      isClosing: (): boolean => false,
      inputAccepted: (): void => undefined,
      isPipeRunAlive: (): Promise<boolean> => Promise.resolve(false),
    },
    listener,
    folder,
    entry,
    pipeSession: createPipeSessionMemory(),
    inbox,
    sha256: digestOf,
    ids: {
      uuid: (): string => {
        const id = `id-${nextSeq}`;
        nextSeq += 1;
        return id;
      },
    },
    clock,
    logger: createMemoryLogger(),
    isReady: (): boolean => isReady,
  });

  return {
    builder,
    clock,
    folder,
    inbox,
    runtime,
    ready: (): void => {
      isReady = true;
    },
  };
}

test("startup waits for readiness, retries a transient folder failure, and shutdown stops serving", async () => {
  const { builder, clock, folder, runtime, ready } = rig();
  folder.failNextPrepare();
  runtime.arm();
  clock.advance(TICK_MS);
  expect(runtime.pathOf(builder)).toBeUndefined();

  ready();
  clock.advance(TICK_MS);
  await runtime.settled();
  expect(runtime.pathOf(builder)).toBeUndefined();
  clock.advance(TICK_MS);
  await runtime.settled();
  expect(runtime.pathOf(builder)).toBe("/run/seatd/inbox/builder.sock");
  // A quiet inbox has only its hourly retention deadline. A profile reload interrupts that quiet.
  expect(clock.pendingTimers).toBe(1);
  runtime.reloaded();
  runtime.changed();
  clock.advance(0);
  await runtime.settled();
  expect(clock.pendingTimers).toBe(1);

  await runtime.stop();
  runtime.changed();
  expect(clock.pendingTimers).toBe(0);
  expect(runtime.pathOf(builder)).toBeUndefined();
});

test("prunes at startup and hourly, never an open row or after stopping", async () => {
  const start = TURN_INBOX_KEPT_MS + HOUR_MS;
  const { builder, clock, inbox, runtime, ready } = rig(start);
  const expired = messageFor("expired", { seat: builder });
  const later = messageFor("later", { seat: builder });
  const waiting = { ...messageFor("waiting", { seat: builder }), run: 1 };
  inbox.insert(endedWith(expired, { at: HOUR_MS, answer: { id: expired.id, receipt: "settled" } }));
  inbox.insert(endedWith(later, { at: HOUR_MS + 2 * TICK_MS, answer: { id: later.id, receipt: "settled" } }));
  inbox.insert(waiting);

  ready();
  runtime.arm();
  clock.advance(TICK_MS);
  await runtime.settled();
  expect(inbox.find(builder, expired.id)).toBeUndefined();
  expect(inbox.find(builder, later.id)).toBeDefined();

  clock.advance(2 * TICK_MS);
  await runtime.settled();
  expect(inbox.find(builder, later.id)).toBeDefined();
  clock.advance(HOUR_MS);
  await runtime.settled();
  clock.advance(TICK_MS);
  await runtime.settled();
  expect(inbox.find(builder, later.id)).toBeUndefined();

  const final = messageFor("on-stop", { seat: builder });
  inbox.insert(endedWith(final, { answer: { id: final.id, receipt: "settled" } }));
  await runtime.stop();
  const before = inbox.find(builder, waiting.id);
  clock.advance(HOUR_MS);
  await runtime.settled();
  expect(before?.finalAt).toBeUndefined();
  expect(before).toBeDefined();
  expect(inbox.find(builder, waiting.id)).toEqual(before);
  expect(inbox.find(builder, final.id)).toBeDefined();
});

test("a failed startup prune leaves the live socket up and waits an hour to try again", async () => {
  const store = createTurnInboxRepositoryMemory();
  const faults = new Set(["prune"]);
  const { builder, clock, inbox, runtime, ready } = rig(TURN_INBOX_KEPT_MS + HOUR_MS, {
    ...store,
    prune: (cutoff: number): number => {
      if (faults.has("prune")) {
        throw new Error("disk busy during pruning");
      }
      return store.prune(cutoff);
    },
  });
  const expired = messageFor("expired-on-start", { seat: builder });
  inbox.insert(endedWith(expired, { answer: { id: expired.id, receipt: "settled" } }));

  ready();
  runtime.arm();
  clock.advance(TICK_MS);
  await runtime.settled();
  expect(runtime.pathOf(builder)).toBe("/run/seatd/inbox/builder.sock");
  expect(inbox.find(builder, expired.id)).toBeDefined();

  faults.clear();
  clock.advance(TICK_MS);
  await runtime.settled();
  expect(inbox.find(builder, expired.id)).toBeDefined();

  clock.advance(HOUR_MS);
  await runtime.settled();
  clock.advance(TICK_MS);
  await runtime.settled();
  expect(inbox.find(builder, expired.id)).toBeUndefined();
  await runtime.stop();
});
