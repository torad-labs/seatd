import {
  type AttachRequest,
  createSeatdClient,
  REPLY_TIMEOUT_MS,
  type SeatdClient,
} from "@seatd/client/seatd-client";
import type { SeatLaunchSection } from "@seatd/protocol/seat-launch";
import { createFakeTerminal, type FakeTerminal, until } from "./_fake-terminal.ts";
import { type StandInDaemon, type StandInDaemonOptions, startStandInDaemon } from "./_stand-in-daemon.ts";
import { standInSocketPath } from "./_stand-in-wire.ts";
import type { AttachEnd } from "./attach-end.policy.ts";
import { runAttachSession, type StartTimer } from "./attach-session.service.ts";

/**
 * What the attach session's integration tests share: a stand-in daemon on a real unix socket, the real
 * client, a fake terminal and a clock run by hand. The daemon and the terminal are the two edges. Integration
 * tests run side by side, so each test starts its own daemon on its own socket and its own client, and ends
 * both itself once its body is done.
 */

/** The token is 64 hex characters. */
const TOKEN_LENGTH = 64;
const TOKEN = "a".repeat(TOKEN_LENGTH);
const SEAT = "agent-1";

/** The window the fake terminal has, and so the crop a viewport attach asks for first. */
const WINDOW = { cols: 80, rows: 24 };

/** The session's clock, run by hand: time moves only when a test says so. */
interface ManualTimers {
  readonly start: StartTimer;
  advance(milliseconds: number): void;
}

interface PendingTimer {
  readonly dueAt: number;
  run(): void;
  isCancelled: boolean;
}

function createManualTimers(): ManualTimers {
  let now = 0;
  let pending: PendingTimer[] = [];
  return {
    start: (milliseconds: number, run: () => void): (() => void) => {
      const timer: PendingTimer = { dueAt: now + milliseconds, run, isCancelled: false };
      pending.push(timer);
      return (): void => {
        timer.isCancelled = true;
      };
    },
    advance(milliseconds: number): void {
      now += milliseconds;
      const due = pending.filter((timer) => !timer.isCancelled && timer.dueAt <= now);
      pending = pending.filter((timer) => !timer.isCancelled && timer.dueAt > now);
      for (const timer of due) {
        if (!timer.isCancelled) {
          timer.run();
        }
      }
    },
  };
}

interface AttachOptions {
  readonly isReadOnly?: boolean;
  readonly daemon?: StandInDaemonOptions;
  readonly tty?: FakeTerminal;
  readonly isViewport?: boolean;
  readonly isSafeRender?: boolean;
  readonly prefixChar?: string;
  readonly replyTimeoutMs?: number;
  /** What the seat runs, as `seatInfo` said before the stream opened. */
  readonly launch?: SeatLaunchSection;
  now?(): number;
}

/** What the attach asks for: a crop of the seat's screen, or under `--raw` the seat's own byte stream. */
function attachRequestOf(isViewport: boolean): AttachRequest {
  if (isViewport) {
    return { seat: SEAT, viewport: WINDOW, shouldRestoreInputModes: true };
  }
  return { seat: SEAT, shouldRestoreInputModes: true };
}

/** Starts a daemon, connects and attaches. What it starts is ended by `disposers`, the one test's own. */
async function attachWith(
  disposers: Array<() => void>,
  endings: Promise<AttachEnd>[],
  options: AttachOptions = {},
): Promise<Attached> {
  const daemon = startStandInDaemon(standInSocketPath(), options.daemon);
  disposers.push(() => daemon.stop());
  const opened = await createSeatdClient({
    socketPath: daemon.socketPath,
    token: TOKEN,
    replyTimeoutMs: options.replyTimeoutMs ?? REPLY_TIMEOUT_MS,
  });
  if (!opened.ok) {
    throw new Error(`the client did not connect: ${opened.error.reason}`);
  }
  const client = opened.value;
  disposers.push(() => client.close());
  const isViewport = options.isViewport ?? true;
  const ack = await client.attach(attachRequestOf(isViewport));
  if (!ack.ok) {
    throw new Error(`the attach was refused: ${ack.error.reason}`);
  }
  const tty = options.tty ?? createFakeTerminal();
  const timers = createManualTimers();
  const ending = runAttachSession({
    seat: SEAT,
    client,
    tty,
    prefixChar: options.prefixChar ?? "\u0001",
    isViewport,
    writeEncodings: ack.value.writeEncodings,
    isSafeRender: options.isSafeRender ?? false,
    isReadOnly: options.isReadOnly === true,
    startTimer: timers.start,
    launch: options.launch,
    now: options.now ?? Date.now,
  });
  endings.push(ending);
  await until(() => tty.isListening, "the session to listen for keys");
  await until(() => daemon.resizes.length > 0, "the initial window resize");
  // An ordered public read ensures the initial resize acknowledgement reached the real client.
  const ready = await client.readScreen(SEAT);
  if (!ready.ok) {
    throw new Error(`the initial window did not settle: ${ready.error.reason}`);
  }
  return { client, daemon, tty, ending, reports: tty.notices, timers };
}

/** Attaches a session that belongs to the one test that asks for it. */
export type Attach = (options?: AttachOptions) => Promise<Attached>;

export interface Attached {
  readonly client: SeatdClient;
  readonly daemon: StandInDaemon;
  readonly tty: FakeTerminal;
  readonly ending: Promise<AttachEnd>;
  /** The lines the session printed for the operator while it ran. */
  readonly reports: readonly string[];
  readonly timers: ManualTimers;
}

/**
 * A test body that attaches. It ends the daemon and the client its own `attach` calls started once its body is
 * done, whether it passed or not, and never one that belongs to a test running beside it.
 */
export function inSession(body: (attach: Attach) => Promise<void>): () => Promise<void> {
  return async (): Promise<void> => {
    const disposers: Array<() => void> = [];
    const endings: Promise<AttachEnd>[] = [];
    try {
      await body((options) => attachWith(disposers, endings, options));
    } finally {
      while (disposers.length > 0) {
        disposers.pop()?.();
      }
      await Promise.all(endings);
    }
  };
}
