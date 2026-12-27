import type { InboxAnswer, InboxMessageAnswer, InboxRequest } from "@seatd/protocol/inbox";
import { createMemoryLogger, type MemoryLogger } from "#kernel/logger.memory.ts";
import { createManualClock, type ManualClock } from "#kernel/manual-clock.memory.ts";
import { parseSeatName, type SeatName } from "#kernel/seat-name.ts";
import { createTurnEntryMemory, type TurnEntryMemory } from "./turn-entry.memory.ts";
import { createTurnInboxRepositoryMemory } from "./turn-inbox.repository.memory.ts";
import type { TurnInboxRepository } from "./turn-inbox.repository.ts";
import type { StoredTurnMessage } from "./turn-inbox.types.ts";
import { createTurnQueue } from "./turn-queue.service.ts";
import type { InboxFollower, TurnQueue } from "./turn-queue-state.service.ts";

/* The turn queue as a test drives it: the memory box at the seam, a manual clock, and followers that keep what they hear. */

const START_MS = 1_795_125_845_000;
/** The microtask turns an answer that waits on the queue's pass needs to land. */
const SETTLE_TURNS = 50;
const TICK_MS = 1000;

/** What a `held` answer says. */
type HeldAnswer = Extract<InboxMessageAnswer, { readonly receipt: "held" }>;

/** A connection's stand-in: it keeps every answer it was written, in order. */
interface Listener extends InboxFollower {
  readonly heard: InboxAnswer[];
  /** What the answers for one message said, in order, by receipt. */
  receiptsOf(id: string): string[];
  /** The `held` answers for one message, in order. */
  heldOf(id: string): HeldAnswer[];
  /** The one answer for an action, such as `{ cancel: "m1" }`, by the action's key. */
  actionAnswer(key: "cancel" | "now" | "stop" | "pending"): InboxAnswer | undefined;
}

/**
 * The memory store with its writes breakable on demand, as a full disk or a locked file breaks SQLite's: a broken
 * write throws and keeps nothing.
 */
interface BreakableInbox extends TurnInboxRepository {
  /** Every insert throws while set. */
  isInsertBroken: boolean;
  /** An update throws while this says so of the row it is handed. */
  breaksUpdate(row: StoredTurnMessage): boolean;
}

function breakableInbox(inner: TurnInboxRepository = createTurnInboxRepositoryMemory()): BreakableInbox {
  const inbox: BreakableInbox = {
    isInsertBroken: false,
    breaksUpdate: (): boolean => false,
    insert: (row: StoredTurnMessage): void => {
      if (inbox.isInsertBroken) {
        throw new Error("the test store refused an insert");
      }
      inner.insert(row);
    },
    update: (row: StoredTurnMessage): void => {
      if (inbox.breaksUpdate(row)) {
        throw new Error("the test store refused an update");
      }
      inner.update(row);
    },
    listOpen: (): readonly StoredTurnMessage[] => inner.listOpen(),
    openOf: inner.openOf,
    find: inner.find,
    findByMessageId: inner.findByMessageId,
    prune: inner.prune,
  };
  return inbox;
}

/** The stand-in digest's seed, multiplier and modulus: a polynomial hash over the text's code points, mod a prime. */
const DIGEST_SEED = 7;
const DIGEST_BASE = 31;
const DIGEST_MODULUS = 2_147_483_647;
const HEX_RADIX = 16;

/**
 * A stand-in for SHA-256 that, like it, keeps none of the words it is given and differs for different words.
 * Runtime APIs live in adapters, so the test does not reach Bun's hasher.
 */
function digestOf(text: string): string {
  const digest = [...text].reduce(
    (hash: number, unit: string): number =>
      (hash * DIGEST_BASE + (unit.codePointAt(0) ?? 0)) % DIGEST_MODULUS,
    DIGEST_SEED,
  );
  return digest.toString(HEX_RADIX);
}

/** A test's own store and clock, to share between two queues of the same seat, as a seat's later process does. */
interface QueueWorldOptions {
  readonly inbox?: BreakableInbox | undefined;
  readonly clock?: ManualClock | undefined;
}

interface QueueWorld {
  readonly entry: TurnEntryMemory;
  readonly inbox: BreakableInbox;
  readonly clock: ManualClock;
  readonly logger: MemoryLogger;
  readonly queue: TurnQueue;
  readonly seat: SeatName;
  /** A new connection's stand-in. */
  listener(): Listener;
  /** Hands the queue a request from a connection, then lets the queue's work run. */
  send(request: InboxRequest, listener: Listener): Promise<void>;
  /** The daemon's once-a-second tick, `times` times, the clock moving each time. */
  tick(times?: number): Promise<void>;
  /** Lets the queue's pending work run. */
  settle(): Promise<void>;
  /** Whether the daemon serves; entries wait while it does not. */
  setReady(isReady: boolean): void;
  /** Whether the seat's run recorded its Done and is ending. */
  setClosing(isClosing: boolean): void;
  /** The work a message with a work id made the run's current work, as the daemon's seats keep it. */
  setWork(workId: string | undefined): void;
  /** The run's current work now: an accepted inbox message, the run's latest input, clears it. */
  work(): string | undefined;
}

function message(id: string, text: string, from = "inbox"): InboxRequest {
  return { kind: "message", id, text, from };
}

/** The `held` answers among those a connection heard, for one message, as the type that says what they carry. */
function heldAnswers(heard: readonly InboxAnswer[], id: string): HeldAnswer[] {
  return heard.filter(
    (answer): answer is HeldAnswer => "id" in answer && answer.id === id && answer.receipt === "held",
  );
}

function listenerOf(): Listener {
  const heard: InboxAnswer[] = [];
  return {
    heard,
    write: (answer: InboxAnswer): void => {
      heard.push(answer);
    },
    heldOf: (id: string): HeldAnswer[] => heldAnswers(heard, id),
    receiptsOf: (id: string): string[] =>
      heard.flatMap((answer) => {
        if ("id" in answer && answer.id === id) {
          return [answer.receipt];
        }
        return [];
      }),
    actionAnswer: (key: "cancel" | "now" | "stop" | "pending"): InboxAnswer | undefined =>
      heard.find((answer) => key in answer),
  };
}

/** The daemon's side of a queue: whether it serves, whether the run is closing, and the run's current work. */
interface SeatSide {
  isReady: boolean;
  isClosing: boolean;
  work: string | undefined;
}

/** Lets the queue's pending work run, through the turns its promises take. */
function settlerOf(queue: TurnQueue): () => Promise<void> {
  return async (): Promise<void> => {
    await queue.settled();
    for (let turn = 0; turn < SETTLE_TURNS; turn += 1) {
      await Promise.resolve();
    }
    await queue.settled();
  };
}

function queueWorld(options: QueueWorldOptions = {}): QueueWorld {
  const parsed = parseSeatName("builder-a");
  if (!parsed.ok) {
    throw new Error("test seat name is not canonical");
  }
  const clock = options.clock ?? createManualClock({ startMs: START_MS });
  const inbox = options.inbox ?? breakableInbox();
  const logger = createMemoryLogger();
  const entry = createTurnEntryMemory();
  const side: SeatSide = { isReady: true, isClosing: false, work: undefined };
  let lastId = 0;
  const queue = createTurnQueue({
    seat: parsed.value,
    entry,
    clock,
    logger,
    inbox,
    run: clock.now(),
    newId: (): string => {
      lastId += 1;
      return `message-${clock.now()}-${lastId}`;
    },
    sha256: digestOf,
    isReady: (): boolean => side.isReady,
    isClosing: (): boolean => side.isClosing,
    onAccepted: (): void => {
      side.work = undefined;
    },
  });
  const settle = settlerOf(queue);
  return {
    entry,
    inbox,
    clock,
    logger,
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
      side.isReady = isNowReady;
    },
    setClosing: (isNowClosing: boolean): void => {
      side.isClosing = isNowClosing;
    },
    setWork: (workId: string | undefined): void => {
      side.work = workId;
    },
    work: (): string | undefined => side.work,
  };
}

export {
  type BreakableInbox,
  breakableInbox,
  digestOf,
  type Listener,
  listenerOf,
  message,
  type QueueWorld,
  queueWorld,
  TICK_MS,
};
