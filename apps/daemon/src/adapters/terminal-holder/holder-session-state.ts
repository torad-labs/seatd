import type { EncodedFrame } from "@seatd/holder-protocol/holder-encoders";
import { authenticatedFrame, type HolderFrameDecoder } from "@seatd/holder-protocol/holder-frames";
import type {
  HolderExit,
  StopAnsweredFields,
  TerminalFields,
  WelcomeHeard,
} from "@seatd/holder-protocol/holder-messages.types";
import { MAX_FRAME_DATA_BYTES, MAX_HOLDER_FRAME_BYTES } from "@seatd/holder-protocol/holder-protocol";
import type { FrameSequence } from "@seatd/host/control-channel";
import type { SeatExit } from "#features/seats/seat.types.ts";
import type {
  HeldTerminal,
  HolderConnection,
  HolderEvents,
  HolderRefusal,
  ReplayStep,
  StartedTerminal,
  TerminalSpawnFailure,
} from "#features/seats/terminal-holder.port.ts";
import type { Clock } from "#kernel/clock.port.ts";
import type { GridSize } from "#kernel/grid-size.ts";
import type { InputRefusal } from "#kernel/input-refusal.ts";
import type { Logger } from "#kernel/logger.port.ts";
import { err, ok, type Result } from "#kernel/result.ts";
import { type Admission, isOverLimit, proofLength, warnBacklog } from "./holder-session-limits.ts";
import type { HolderWaits } from "./holder-waits.ts";

/*
 * One controller session with the terminal holder (docs/architecture.md section 4): where it stands, the
 * frames it sends, which wait while the socket is full, and how it ends.
 */

/** What the connection is doing: being handed the terminals, or carrying the live exchange. */
type Phase =
  | { readonly kind: "greeting" }
  | { readonly kind: "handing"; readonly welcome: WelcomeHeard; readonly held: HeldTerminal[] }
  | { readonly kind: "live" }
  | { readonly kind: "ended" };

function flushSocketSafely(session: Session): void {
  try {
    session.socket.flush();
  } catch (error) {
    session.logger.warn("flushing the terminal holder socket on detach failed", { error: String(error) });
  }
}

/** Whether a frame was queued for the holder in order, or why it was not: nothing was queued then. */
type Sent = Result<void, InputRefusal>;

/** What a byte-carrying frame adds to its bytes: the length prefix, the kind and the terminal id. */
const FRAME_OVERHEAD_BYTES: number = MAX_HOLDER_FRAME_BYTES - MAX_FRAME_DATA_BYTES;

/** A frame to queue, and how it meets the limit. */
interface Queuing {
  readonly frame: EncodedFrame;
  readonly admission: Admission;
}

function enqueue(session: Session, queuing: Queuing): Sent {
  const { frame, admission } = queuing;
  if (session.phase.kind === "ended" || session.isDetaching) {
    return err("holderDetached");
  }
  if (!frame.ok) {
    session.logger.error("a frame for the terminal holder is too large to send", {
      byteLength: frame.error.byteLength,
    });
    return err("tooLarge");
  }
  const byteLength = frame.value.byteLength + proofLength(session);
  if (isOverLimit(session.unsentBytes, { byteLength, admission })) {
    if (admission === "bounded") {
      warnBacklog(session, byteLength);
      return err("holderBacklogged");
    }
    end(session, `the terminal holder is not reading: ${session.unsentBytes} bytes wait for its socket`);
    return err("holderDetached");
  }
  if (session.controller === undefined) {
    session.unsent.push(frame.value);
  } else {
    session.unsent.push(authenticatedFrame(frame.value, session.controller.tag(frame.value)));
  }
  session.unsentBytes += byteLength;
  flush(session);
  // A socket that failed while handing frames over ended the session: this frame may have been partly written, so it
  // is neither taken nor known unsent, and is never sent again.
  if (hasEnded(session)) {
    return err("holderLost");
  }
  return ok();
}

/** Whether the session is over, for a second look after a call that may end it: the compiler keeps a phase it saw read. */
export function hasEnded(session: Session): boolean {
  return session.phase.kind === "ended";
}

/** Why a spawn in flight failed when its connection ended before the holder answered it. */
export const CONNECTION_ENDED = "the connection to the terminal holder ended";

export type SpawnAnswer = Result<StartedTerminal, TerminalSpawnFailure>;

/** A terminal the holder is handing over, built from its `terminal` frame and the replay frames after it. */
export interface Handing {
  readonly fields: TerminalFields;
  readonly steps: ReplayStep[];
}

/** Minimal socket surface a holder session writes to and closes (`Bun.Socket<undefined>` satisfies this). */
export interface SessionSocket {
  write(bytes: Uint8Array): number;
  flush(): void;
  end(): void;
}

export interface Session {
  controller?: FrameSequence;
  greeting?: { token: string; bytes: Uint8Array } | undefined;
  readonly logger: Logger;
  /** The session's time, which its handover deadline and its evidence replies' deadlines both read. */
  readonly clock: Clock;
  readonly events: HolderEvents;
  readonly socket: SessionSocket;
  readonly decoder: HolderFrameDecoder;
  readonly answer: PromiseWithResolvers<Result<HolderConnection, HolderRefusal>>;
  readonly stops: Map<number, { readonly id: number; answer(isDelivered: boolean): void }>;
  readonly spawns: Map<number, (answer: SpawnAnswer) => void>;
  /** Bytes the socket did not take yet, sent in order once it drains. */
  readonly unsent: Uint8Array[];
  /** The bytes `unsent` holds, kept beside it so a bound reads in one step. */
  unsentBytes: number;
  /** True from the first refusal of a stall until the queue empties, so a stall is logged once and not per write. */
  isBacklogWarned: boolean;
  readonly handing: Map<number, Handing>;
  phase: Phase;
  nextRequest: number;
  isDetached: boolean;
  /**
   * True once the detach frame has been queued, the last frame the session sends: it waits for queued bytes to drain
   * before closing, and sends nothing more.
   */
  isDetaching: boolean;
  /** Resolved once a detaching session finishes draining or ends. */
  drained: PromiseWithResolvers<void> | undefined;
  waits?: HolderWaits;
}

export function createSession(options: {
  readonly logger: Logger;
  readonly clock: Clock;
  readonly events: HolderEvents;
  readonly socket: SessionSocket;
  readonly decoder: HolderFrameDecoder;
  readonly answer: PromiseWithResolvers<Result<HolderConnection, HolderRefusal>>;
}): Session {
  return {
    ...options,
    stops: new Map(),
    spawns: new Map(),
    unsent: [],
    unsentBytes: 0,
    isBacklogWarned: false,
    handing: new Map(),
    phase: { kind: "greeting" },
    nextRequest: 0,
    isDetached: false,
    isDetaching: false,
    drained: undefined,
  };
}

export function answerStop(session: Session, reply: StopAnsweredFields): void {
  const pending = session.stops.get(reply.request);
  if (pending?.id === reply.id) {
    session.stops.delete(reply.request);
    pending.answer(reply.isDelivered);
  }
}

export function exitOf(exit: HolderExit): SeatExit {
  return { code: exit.code, signal: exit.signal };
}

export function sizeOf(fields: { readonly cols: number; readonly rows: number }): GridSize {
  return { cols: fields.cols, rows: fields.rows };
}

export function flush(session: Session): void {
  while (session.unsent.length > 0) {
    const [next] = session.unsent;
    if (next === undefined) {
      return;
    }
    let written: number;
    try {
      written = session.socket.write(next);
    } catch (error) {
      end(session, `writing to the terminal holder failed: ${String(error)}`);
      return;
    }
    if (written < 0) {
      end(session, "writing to the terminal holder failed: socket write returned -1");
      return;
    }
    if (written < next.byteLength) {
      session.unsent[0] = next.subarray(written);
      session.unsentBytes -= written;
      return;
    }
    session.unsentBytes -= next.byteLength;
    session.unsent.shift();
  }
  session.isBacklogWarned = false;
  if (session.isDetaching && session.phase.kind !== "ended") {
    finishDetach(session);
  }
}

/** A detaching session whose last frame, the detach, is written: the socket flushes and the session ends. */
export function finishDetach(session: Session): void {
  flushSocketSafely(session);
  end(session, "this daemon detached");
}

/** Why a write of `byteLength` bytes would be refused right now, or undefined when it would be queued. */
export function writeRefusalNow(
  session: Session,
  byteLength: number,
): "holderDetached" | "tooLarge" | "holderBacklogged" | undefined {
  if (session.phase.kind === "ended" || session.isDetaching) {
    return "holderDetached";
  }
  if (byteLength > MAX_FRAME_DATA_BYTES) {
    return "tooLarge";
  }
  // The queue counts whole frames, so the check counts the frame this write would be: its bytes and its header.
  const frame = {
    byteLength: byteLength + FRAME_OVERHEAD_BYTES + proofLength(session),
    admission: "bounded",
  } as const;
  if (isOverLimit(session.unsentBytes, frame)) {
    return "holderBacklogged";
  }
  return undefined;
}

/**
 * Queues a frame that carries the terminals' bytes or can be done without (input, a checkpoint, a spawn, a wait) and
 * writes what the socket takes, and says whether the frame is queued: over the limit it is refused. Nothing goes after
 * the detach frame, which is the last. Queued means in order behind every earlier frame and never sent again.
 */
export function send(session: Session, frame: EncodedFrame): Sent {
  return enqueue(session, { frame, admission: "bounded" });
}

/**
 * Queues a small frame that must not be lost (a resize, a signal, a release, a stop, the goodbye). It passes the limit
 * by a little, and a holder that lets more than that pile up is not reading, so the connection ends as lost.
 */
export function sendControl(session: Session, frame: EncodedFrame): Sent {
  return enqueue(session, { frame, admission: "control" });
}

/** Ends the session once: a spawn in flight fails, and the controller hears why unless it detached. */
export function end(session: Session, reason: string): void {
  const { phase } = session;
  if (phase.kind === "ended") {
    return;
  }
  session.phase = { kind: "ended" };
  if (session.unsent.length > 0) {
    session.logger.warn(
      "the terminal holder connection ended with frames it never took; they are not sent again",
      {
        frames: session.unsent.length,
        bytes: session.unsentBytes,
        reason,
      },
    );
  }
  session.unsent.length = 0;
  session.unsentBytes = 0;
  const { drained } = session;
  session.drained = undefined;
  session.waits?.close();
  for (const answer of session.spawns.values()) {
    answer(err({ reason: CONNECTION_ENDED }));
  }
  session.spawns.clear();
  for (const stop of session.stops.values()) {
    stop.answer(false);
  }
  session.stops.clear();
  if (phase.kind !== "live") {
    session.answer.resolve(err({ kind: "unreachable", reason }));
  } else if (!session.isDetached) {
    session.events.disconnected({ kind: "lost", reason });
  }
  try {
    session.socket.end();
  } catch (error) {
    session.logger.warn("ending the terminal holder socket threw", { error: String(error) });
  }
  drained?.resolve();
}
