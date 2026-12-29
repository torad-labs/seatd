import { createMemoryLogger } from "@seatd/host/logger.memory";
import { createManualClock } from "@seatd/host/manual-clock.memory";
import { seatNamed } from "#kernel/_seat-names.ts";
import { settle as settleTurns } from "#kernel/_settle.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import { digestOf } from "./_turn-queue-world.ts";
import { unwatchedInput } from "./_unwatched-input.ts";
import { createInboxFolderMemory } from "./inbox-folder.memory.ts";
import { createInboxListenerMemory } from "./inbox-listener.memory.ts";
import type { InboxSeat, InboxSeats } from "./inbox-seats.port.ts";
import { createInboxSockets } from "./inbox-sockets.service.ts";
import { createPipeSessionMemory } from "./pipe-session.memory.ts";
import { createTurnEntryMemory } from "./turn-entry.memory.ts";
import { createTurnInboxRepositoryMemory } from "./turn-inbox.repository.memory.ts";

/* The inbox sockets as a test drives them: memory folder, listener, box and pipe session at the seams, a manual clock. */

const encoder = new TextEncoder();
const ROOT = "/run/seatd";
const START_MS = 1_795_125_845_000;
const SETTLE_TURNS = 50;
const OWNER_ONLY_FOLDER = 0o700;
const OWNER_ONLY_SOCKET = 0o600;

function takingTurns(raw: string, names: readonly string[] = [raw]): InboxSeat {
  return { key: seatNamed(raw), run: 1, names, canTakeTurns: true, isPipe: false };
}

interface World {
  readonly clock: ReturnType<typeof createManualClock>;
  readonly seats: InboxSeat[];
  readonly folder: ReturnType<typeof createInboxFolderMemory>;
  readonly listener: ReturnType<typeof createInboxListenerMemory>;
  readonly entry: ReturnType<typeof createTurnEntryMemory>;
  readonly pipeSession: ReturnType<typeof createPipeSessionMemory>;
  readonly inbox: ReturnType<typeof createTurnInboxRepositoryMemory>;
  readonly sockets: ReturnType<typeof createInboxSockets>;
}

function world(
  seats: InboxSeat[],
  options: {
    readonly inbox?: ReturnType<typeof createTurnInboxRepositoryMemory>;
    readonly isPipeRunAlive?: InboxSeats["isPipeRunAlive"];
    /** Whether the daemon serves; always, unless a test takes its lease away for a while. */
    isReady?(): boolean;
  } = {},
): World {
  const folder = createInboxFolderMemory({ root: ROOT });
  const listener = createInboxListenerMemory();
  const entry = createTurnEntryMemory();
  const pipeSession = createPipeSessionMemory();
  const inbox = options.inbox ?? createTurnInboxRepositoryMemory();
  let lastId = 0;
  const clock = createManualClock(START_MS);
  const sockets = createInboxSockets({
    watchInput: unwatchedInput,
    seats: {
      list: (): readonly InboxSeat[] => seats,
      runOf: (seat: SeatName): number | undefined => seats.find((row) => row.key === seat)?.run,
      isClosing: (): boolean => false,
      inputAccepted: (): void => undefined,
      isPipeRunAlive: options.isPipeRunAlive ?? ((): Promise<boolean> => Promise.resolve(false)),
    },
    listener,
    folder,
    entry,
    pipeSession,
    inbox,
    sha256: digestOf,
    newId: (): string => {
      lastId += 1;
      return `uuid-${lastId}`;
    },
    clock,
    logger: createMemoryLogger(),
    isReady: options.isReady ?? ((): boolean => true),
  });
  return { clock, seats, folder, listener, entry, pipeSession, inbox, sockets };
}

function line(value: unknown): Uint8Array {
  return encoder.encode(`${JSON.stringify(value)}\n`);
}

function settle(): Promise<void> {
  return settleTurns(SETTLE_TURNS);
}

export { line, OWNER_ONLY_FOLDER, OWNER_ONLY_SOCKET, ROOT, settle, takingTurns, world };
