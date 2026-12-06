import type { EncodedFrame } from "@seatd/holder-protocol/holder-encoders";
import type { HolderFrameDecoder } from "@seatd/holder-protocol/holder-frames";
import type {
  HolderExit,
  StopAnsweredFields,
  TerminalFields,
  WelcomeFields,
} from "@seatd/holder-protocol/holder-messages.types";
import type { SeatExit } from "#features/seats/seat.types.ts";
import type {
  HeldTerminal,
  HolderConnection,
  HolderEvents,
  HolderRefusal,
  ReplayStep,
  StartedTerminal,
} from "#features/seats/terminal-holder.port.ts";
import type { Clock } from "#kernel/clock.port.ts";
import type { GridSize } from "#kernel/grid-size.ts";
import type { Logger } from "#kernel/logger.port.ts";
import { err, type Result } from "#kernel/result.ts";
import type { HolderWaits } from "./holder-waits.ts";

/*
 * One controller session with the terminal holder (20-terminal-holder.md section 4): where it stands, the
 * frames it sends, which wait while the socket is full, and how it ends.
 */

/** What the connection is doing: being handed the terminals, or carrying the live exchange. */
type Phase =
  | { readonly kind: "greeting" }
  | { readonly kind: "handing"; readonly welcome: WelcomeFields; readonly held: HeldTerminal[] }
  | { readonly kind: "live" }
  | { readonly kind: "ended" };

function flushSocketSafely(session: Session): void {
  try {
    session.socket.flush();
  } catch (error) {
    session.logger.warn("flushing the terminal holder socket on detach failed", { error: String(error) });
  }
}

/** Why a spawn in flight failed when its connection ended before the holder answered it. */
export const CONNECTION_ENDED = "the connection to the terminal holder ended";

export type SpawnAnswer = Result<StartedTerminal, { readonly reason: string }>;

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
    if (session.phase.kind === "ended") {
      return;
    }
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
      return;
    }
    session.unsent.shift();
  }
  if (session.isDetaching && session.phase.kind !== "ended") {
    finishDetach(session);
  }
}

/** A detaching session whose last frame, the detach, is written: the socket flushes and the session ends. */
export function finishDetach(session: Session): void {
  flushSocketSafely(session);
  end(session, "this daemon detached");
}

/** Queues a frame and writes what the socket takes. Nothing goes after the detach frame, which is the last. */
export function send(session: Session, frame: EncodedFrame): void {
  if (session.phase.kind === "ended" || session.isDetaching) {
    return;
  }
  if (!frame.ok) {
    session.logger.error("a frame for the terminal holder is too large to send", {
      byteLength: frame.error.byteLength,
    });
    return;
  }
  session.unsent.push(frame.value);
  flush(session);
}

/** Ends the session once: a spawn in flight fails, and the controller hears why unless it detached. */
export function end(session: Session, reason: string): void {
  const { phase } = session;
  if (phase.kind === "ended") {
    return;
  }
  session.phase = { kind: "ended" };
  session.unsent.length = 0;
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
