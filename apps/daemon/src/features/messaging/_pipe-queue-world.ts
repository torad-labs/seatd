import { createMemoryLogger } from "@seatd/host/logger.memory";
import { createManualClock, type ManualClock } from "@seatd/host/manual-clock.memory";
import { seatNamed } from "#kernel/_seat-names.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import {
  type BreakableInbox,
  breakableInbox,
  digestOf,
  driverOf,
  type Listener,
  listenerOf,
  message,
  type QueueDriver,
  START_MS,
  TICK_MS,
} from "./_turn-queue-world.ts";
import { createPipeQueue } from "./pipe-queue.service.ts";
import { createPipeSessionMemory, type PipeSessionMemory } from "./pipe-session.memory.ts";
import { MEMORY_SETTLE_MS } from "./pipe-session-launcher.memory.ts";
import type { StoredTurnMessage } from "./turn-inbox.types.ts";
import type { TurnQueue } from "./turn-queue-state.service.ts";

/* A pipe seat's queue as a test drives it: the memory Claude Code session at the seam, a manual clock, and listeners. */

/** Ticks enough for a cancel's settle time to pass. */
const SETTLE_TICKS: number = MEMORY_SETTLE_MS / TICK_MS + 1;

interface PipeQueueWorld extends QueueDriver {
  readonly session: PipeSessionMemory;
  readonly inbox: BreakableInbox;
  readonly clock: ManualClock;
  readonly queue: TurnQueue;
  readonly seat: SeatName;
  listener(): Listener;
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
  const seat = seatNamed("desk");
  const clock = createManualClock(START_MS);
  const session = createPipeSessionMemory();
  const inbox = options.inbox ?? breakableInbox();
  let isReady = true;
  let lastId = 0;
  const queue = createPipeQueue({
    seat,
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
  return {
    session,
    inbox,
    clock,
    queue,
    seat,
    listener: listenerOf,
    ...driverOf(queue, clock),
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

export { type PipeQueueWorld, pipeQueueWorld, queuedWorld, SETTLE_TICKS };
