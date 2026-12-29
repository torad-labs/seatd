import { createHolderFrameDecoder } from "@seatd/holder-protocol/holder-frames";
import type { WelcomeFields } from "@seatd/holder-protocol/holder-messages.types";
import { EXACT_STOP_CAPABILITY, OUTPUT_GAP_CAPABILITY } from "@seatd/holder-protocol/holder-protocol";
import { createMemoryLogger, type MemoryLogger } from "@seatd/host/logger.memory";
import { createManualClock, type ManualClock } from "@seatd/host/manual-clock.memory";
import type {
  HolderConnection,
  HolderDisconnect,
  HolderRefusal,
  TerminalSpawn,
} from "#features/seats/terminal-holder.port.ts";
import { parseAbsolutePath } from "#kernel/absolute-path.ts";
import type { GridSize } from "#kernel/grid-size.ts";
import type { Result } from "#kernel/result.ts";
import { createSession, type Session, type SessionSocket } from "./holder-session-state.ts";

/*
 * A holder session over a fake socket, for the tests of what a session queues, writes and refuses: a socket that
 * takes everything, a prefix, nothing or fails, and the welcome of a current holder.
 */

const CHECKPOINT_GRID: GridSize = { cols: 80, rows: 24 };
const ROOT = parseAbsolutePath("/");
if (!ROOT.ok) {
  throw new Error("/ is not an absolute path");
}
const SPAWN_REQUEST: TerminalSpawn = {
  argv: ["/usr/bin/true"],
  cwd: ROOT.value,
  env: {},
  size: CHECKPOINT_GRID,
  terminalName: "xterm-256color",
  tag: { seat: "lab-1" },
};

interface FakeSocket {
  readonly socket: SessionSocket;
  readonly written: Uint8Array[];
  flushed: readonly Uint8Array[];
  isEnded: boolean;
  writeBehavior: "full" | "prefix" | "backpressured" | "minus-one" | "throw";
}

function createFakeSocket(): FakeSocket {
  const written: Uint8Array[] = [];
  const fake: FakeSocket = {
    written,
    flushed: [],
    isEnded: false,
    writeBehavior: "full",
    socket: {
      write: (bytes: Uint8Array): number => {
        if (fake.writeBehavior === "minus-one") {
          return -1;
        }
        if (fake.writeBehavior === "throw") {
          throw new Error("EPIPE");
        }
        if (fake.writeBehavior === "backpressured") {
          return 0;
        }
        if (fake.writeBehavior === "prefix") {
          written.push(bytes.slice(0, 1));
          return 1;
        }
        written.push(Uint8Array.from(bytes));
        return bytes.byteLength;
      },
      flush: (): void => {
        fake.flushed = written.slice();
      },
      end: (): void => {
        fake.isEnded = true;
      },
    },
  };
  return fake;
}

function liveSession(fake: FakeSocket): {
  readonly session: Session;
  readonly disconnected: HolderDisconnect[];
  readonly logger: MemoryLogger;
  readonly clock: ManualClock;
} {
  const disconnected: HolderDisconnect[] = [];
  const logger = createMemoryLogger();
  const clock = createManualClock();
  const answer = Promise.withResolvers<Result<HolderConnection, HolderRefusal>>();
  const session = createSession({
    logger,
    clock,
    events: {
      output: (): void => undefined,
      exited: (): void => undefined,
      stopping: (): void => undefined,
      disconnected: (cause: HolderDisconnect): void => {
        disconnected.push(cause);
      },
    },
    socket: fake.socket,
    decoder: createHolderFrameDecoder(),
    answer,
  });
  session.phase = { kind: "live" };
  return { session, disconnected, logger, clock };
}

/** The welcome of a current holder: it takes an exact Stop and an output gap. */
const WELCOME: WelcomeFields = {
  protocol: 1,
  holder: { pid: 100, instance: "i1", startedAt: 1 },
  capabilities: [EXACT_STOP_CAPABILITY, OUTPUT_GAP_CAPABILITY],
  replayBytes: 1024,
  build: { kind: "source", bun: "1.4.5" },
};

export { CHECKPOINT_GRID, createFakeSocket, type FakeSocket, liveSession, SPAWN_REQUEST, WELCOME };
