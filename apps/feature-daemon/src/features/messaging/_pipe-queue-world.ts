import type { InboxRequest } from "@seatd/protocol/inbox";
import { createMemoryLogger } from "#kernel/logger.memory.ts";
import { createManualClock, type ManualClock } from "#kernel/manual-clock.memory.ts";
import { parseSeatName, type SeatName } from "#kernel/seat-name.ts";
import {
  type BreakableInbox,
  breakableInbox,
  digestOf,
  type Listener,
  listenerOf,
  message,
  TICK_MS,
} from "./_turn-queue-world.ts";
import { createPipeQueue } from "./pipe-queue.service.ts";
import { createPipeSessionMemory, type PipeSessionMemory } from "./pipe-session.memory.ts";
import type { StoredTurnMessage } from "./turn-inbox.types.ts";
import type { TurnQueue } from "./turn-queue-state.service.ts";

/* A pipe seat's queue as a test drives it: the memory Claude Code session at the seam, a manual clock, and listeners. */

const START_MS = 1_795_125_845_000;
const SETTLE_TURNS = 50;

interface PipeQueueWorld {
  readonly session: PipeSessionMemory;
  readonly inbox: BreakableInbox;
  readonly clock: ManualClock;
  readonly queue: TurnQueue;
  readonly seat: SeatName;
  listener(): Listener;
  /** Hands the queue a request from a connection, then lets the queue's work run. */
  send(request: InboxRequest, listener: Listener): Promise<void>;
  /** The daemon's once-a-second tick, `times` times, the clock moving each time. */
  tick(times?: number): Promise<void>;
  settle(): Promise<void>;
  setReady(isReady: boolean): void;
}

/**
 * A store to share between two queues of the same seat, as a seat's later process does, and the rows a restarted
 * daemon opens the queue with.
 */
interface PipeQueueWorldOptions {
  readonly inbox?: BreakableInbox | undefined;
  readonly waiting?: readonly StoredTurnMessage[] | undefined;
}

function pipeQueueWorld(options: PipeQueueWorldOptions = {}): PipeQueueWorld {
  const parsed = parseSeatName("desk");
  if (!parsed.ok) {
    throw new Error("test seat name is not canonical");
  }
  const clock = createManualClock({ startMs: START_MS });
  const session = createPipeSessionMemory();
  const inbox = options.inbox ?? breakableInbox();
  let isReady = true;
  let lastId = 0;
  const queue = createPipeQueue({
    seat: parsed.value,
    session,
    clock,
    logger: createMemoryLogger(),
    inbox,
    waiting: options.waiting,
    run: clock.now(),
    sha256: digestOf,
    isReady: (): boolean => isReady,
    newId: (): string => {
      lastId += 1;
      return `uuid-${lastId}`;
    },
  });
  const settle = async (): Promise<void> => {
    await queue.settled();
    for (let turn = 0; turn < SETTLE_TURNS; turn += 1) {
      await Promise.resolve();
    }
    await queue.settled();
  };
  return {
    session,
    inbox,
    clock,
    queue,
    seat: parsed.value,
    listener: listenerOf,
    send: async (request: InboxRequest, listener: Listener): Promise<void> => {
      queue.receive(request, listener);
      await settle();
    },
    tick: async (times = 1): Promise<void> => {
      for (let count = 0; count < times; count += 1) {
        clock.advance(TICK_MS);
        queue.tick();
        await settle();
      }
    },
    settle,
    setReady: (isNowReady: boolean): void => {
      isReady = isNowReady;
    },
  };
}

/** A session running a turn, with message m1 queued in it and held. */
async function queuedWorld(): Promise<{ readonly world: PipeQueueWorld; readonly caller: Listener }> {
  const world = pipeQueueWorld();
  const caller = world.listener();
  world.session.startTurn();
  await world.send(message("m1", "Ship it after the docs"), caller);
  await world.tick();
  return { world, caller };
}

export { type PipeQueueWorld, pipeQueueWorld, queuedWorld };
