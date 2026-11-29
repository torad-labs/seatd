import type { EncodedFrame } from "@seatd/holder-protocol/holder-encoders";
import type { HolderFrameDecoder } from "@seatd/holder-protocol/holder-frames";
import type { HolderExit, TerminalFields, WelcomeFields } from "@seatd/holder-protocol/holder-messages.types";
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

/** Why a spawn in flight failed when its connection ended before the holder answered it. */
export const CONNECTION_ENDED = "the connection to the terminal holder ended";

export type SpawnAnswer = Result<StartedTerminal, { readonly reason: string }>;

/** A terminal the holder is handing over, built from its `terminal` frame and the replay frames after it. */
export interface Handing {
  readonly fields: TerminalFields;
  readonly steps: ReplayStep[];
}

export interface Session {
  readonly logger: Logger;
  /** The session's time, which its handover deadline and its evidence replies' deadlines both read. */
  readonly clock: Clock;
  readonly events: HolderEvents;
  readonly socket: Bun.Socket<undefined>;
  readonly decoder: HolderFrameDecoder;
  readonly answer: PromiseWithResolvers<Result<HolderConnection, HolderRefusal>>;
  readonly spawns: Map<number, (answer: SpawnAnswer) => void>;
  /** Bytes the socket did not take yet, sent in order once it drains. */
  readonly unsent: Uint8Array[];
  readonly handing: Map<number, Handing>;
  phase: Phase;
  nextRequest: number;
  isDetached: boolean;
  waits?: HolderWaits;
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
    const written = session.socket.write(next);
    if (written < next.byteLength) {
      session.unsent[0] = next.subarray(Math.max(0, written));
      return;
    }
    session.unsent.shift();
  }
}

export function send(session: Session, frame: EncodedFrame): void {
  if (session.phase.kind === "ended") {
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
  session.waits?.close();
  for (const answer of session.spawns.values()) {
    answer(err({ reason: CONNECTION_ENDED }));
  }
  session.spawns.clear();
  if (phase.kind !== "live") {
    session.answer.resolve(err({ kind: "unreachable", reason }));
  } else if (!session.isDetached) {
    session.events.disconnected({ kind: "lost", reason });
  }
  session.socket.end();
}
