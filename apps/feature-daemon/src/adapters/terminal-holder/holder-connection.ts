import {
  type EncodedFrame,
  encodeCheckpoint,
  encodeDetach,
  encodeRelease,
  encodeResize,
  encodeSignal,
  encodeSpawn,
  encodeStopExact,
  encodeWrite,
} from "@seatd/holder-protocol/holder-encoders";
import type { WelcomeHeard } from "@seatd/holder-protocol/holder-messages.types";
import {
  EXACT_STOP_CAPABILITY,
  isHolderSignal,
  OUTPUT_GAP_CAPABILITY,
  TERMINAL_WAIT_CAPABILITY,
} from "@seatd/holder-protocol/holder-protocol";
import { EXACT_STOP_OBSERVE_MS } from "@seatd/host/exact-stop";
import type { SeatSignal } from "#features/seats/seat.types.ts";
import type { WriteOutcome } from "#features/seats/seat-input.types.ts";
import type {
  HeldTerminal,
  HolderConnection,
  ScreenCheckpoint,
  TerminalSpawn,
} from "#features/seats/terminal-holder.port.ts";
import type { GridSize } from "#kernel/grid-size.ts";
import type { InputRefusal } from "#kernel/input-refusal.ts";
import { err } from "#kernel/result.ts";
import {
  CONNECTION_ENDED,
  end,
  finishDetach,
  type Session,
  type SpawnAnswer,
  send,
  sendControl,
  writeRefusalNow,
} from "./holder-session-state.ts";
import { createHolderWaits } from "./holder-waits.ts";

/*
 * The connection a session answers once the holder has handed its terminals over (20-terminal-holder.md
 * section 4): the requests this daemon sends over it, each a frame.
 */

/** Fallback drain bound when a caller triggers fire-and-forget `detach()` with queued outbound bytes. */
const DEFAULT_DETACH_DRAIN_MS = 2000;

/** The time an exact stop's answer has to come, past what the holder itself takes to see the process end. */
const STOP_ANSWER_MARGIN_MS = 1000;
/** How long an exact stop waits for the holder's answer: a holder that says nothing by then has confirmed nothing. */
const STOP_ANSWER_WAIT_MS: number = EXACT_STOP_OBSERVE_MS + STOP_ANSWER_MARGIN_MS;

/**
 * How long a spawn waits for the holder's answer. A holder that runs answers one within milliseconds, so one that has
 * said nothing by then is stalled, and whoever waits on the launch, its Stop included, is told it failed.
 */
const SPAWN_ANSWER_WAIT_MS = 10_000;

function isSessionEnded(session: Session): boolean {
  return session.phase.kind === "ended";
}

function beginDetach(session: Session): Promise<void> | undefined {
  if (isSessionEnded(session)) {
    return undefined;
  }
  session.isDetached = true;
  if (!session.isDetaching) {
    // The detach frame is the last one queued: once it is, `send` takes no more.
    sendControl(session, encodeDetach());
    session.isDetaching = true;
  }
  if (isSessionEnded(session)) {
    return undefined;
  }
  if (session.unsent.length === 0) {
    finishDetach(session);
    return undefined;
  }
  const drained = session.drained ?? Promise.withResolvers<void>();
  session.drained = drained;
  return drained.promise;
}

function detachWithDeadline(session: Session, deadlineMs: number): Promise<void> {
  const waiting = beginDetach(session);
  if (waiting === undefined) {
    return Promise.resolve();
  }
  const timer = session.clock.setTimer(Math.max(0, deadlineMs), () => {
    end(session, "this daemon detached before queued frames finished draining");
  });
  return waiting.finally(() => {
    session.clock.clearTimer(timer);
  });
}

function checkpoint(session: Session, id: number, drawn: ScreenCheckpoint): void {
  send(
    session,
    encodeCheckpoint({
      id,
      offset: drawn.offset,
      cols: drawn.size.cols,
      rows: drawn.size.rows,
      screen: drawn.screen,
    }),
  );
}

/**
 * Ends a terminal the holder started once its spawn had failed here: no seat has it, so nothing else would. The exact
 * stop answers once the holder saw the process end, or in bounded time. The kill goes first by itself, for a holder too
 * old to take that stop.
 */
async function endLateTerminal(session: Session, answer: SpawnAnswer): Promise<void> {
  if (!answer.ok) {
    return;
  }
  const { id, pid } = answer.value;
  session.logger.warn("ending a terminal whose spawn the holder answered too late", { terminal: id, pid });
  sendControl(session, encodeSignal({ id, signal: "SIGKILL" }));
  await stopExact(session, id);
  sendControl(session, encodeRelease({ id }));
}

function spawn(session: Session, request: TerminalSpawn): Promise<SpawnAnswer> {
  if (session.phase.kind === "ended" || session.isDetaching) {
    return Promise.resolve(err({ reason: CONNECTION_ENDED }));
  }
  session.nextRequest += 1;
  const number = session.nextRequest;
  const frame = encodeSpawn({
    request: number,
    argv: request.argv,
    cwd: request.cwd,
    env: request.env,
    cols: request.size.cols,
    rows: request.size.rows,
    terminalName: request.terminalName,
    tag: request.tag,
  });
  if (!frame.ok) {
    return Promise.resolve(
      err({
        reason: `the terminal holder's spawn frame is too large: ${frame.error.byteLength} bytes exceeds ${frame.error.maxByteLength}`,
      }),
    );
  }
  const answered = Promise.withResolvers<SpawnAnswer>();
  const timer = session.clock.setTimer(SPAWN_ANSWER_WAIT_MS, () => {
    const lateEnd = Promise.withResolvers<void>();
    session.spawns.set(number, (late: SpawnAnswer): void => lateEnd.resolve(endLateTerminal(session, late)));
    session.logger.warn("the terminal holder did not answer a spawn in time", { request: number });
    answered.resolve(
      err({ reason: "the terminal holder did not answer the spawn in time", lateEnd: lateEnd.promise }),
    );
  });
  session.spawns.set(number, (answer: SpawnAnswer): void => {
    session.clock.clearTimer(timer);
    answered.resolve(answer);
  });
  const sent = send(session, frame);
  if (!sent.ok) {
    session.spawns.delete(number);
    session.clock.clearTimer(timer);
    return Promise.resolve(
      err({ reason: `the terminal holder is not taking frames (${sent.error}): the spawn was not sent` }),
    );
  }
  return answered.promise;
}

function signal(session: Session, id: number, name: SeatSignal): void {
  session.waits?.invalidate(id);
  if (!isHolderSignal(name)) {
    session.logger.warn("a signal the terminal holder does not send was dropped", {
      terminal: id,
      signal: name,
    });
    return;
  }
  sendControl(session, encodeSignal({ id, signal: name }));
}

function stopExact(session: Session, id: number): Promise<boolean> {
  if (session.phase.kind !== "live" || session.isDetaching) {
    return Promise.resolve(false);
  }
  session.waits?.invalidate(id);
  session.nextRequest += 1;
  const request = session.nextRequest;
  const answer = Promise.withResolvers<boolean>();
  const timer = session.clock.setTimer(STOP_ANSWER_WAIT_MS, () => {
    session.stops.delete(request);
    session.logger.warn("the terminal holder did not answer a stop in time", { terminal: id });
    answer.resolve(false);
  });
  session.stops.set(request, {
    id,
    answer: (isDelivered: boolean): void => {
      session.clock.clearTimer(timer);
      answer.resolve(isDelivered);
    },
  });
  const sent = sendControl(session, encodeStopExact({ request, id }));
  if (!sent.ok) {
    session.stops.delete(request);
    session.clock.clearTimer(timer);
    return Promise.resolve(false);
  }
  return answer.promise;
}

export function connectionOf(
  session: Session,
  handed: { readonly welcome: WelcomeHeard; readonly held: readonly HeldTerminal[] },
): HolderConnection {
  const { welcome, held } = handed;
  const canCheckpoint = welcome.capabilities.includes(OUTPUT_GAP_CAPABILITY);
  if (!canCheckpoint) {
    session.logger.warn(
      "the holder cannot report output gaps; keeping its raw replay instead of checkpoints",
    );
  }
  const waits = createHolderWaits({
    holderInstance: welcome.holder.instance,
    isSupported: welcome.capabilities.includes(TERMINAL_WAIT_CAPABILITY),
    clock: session.clock,
    send: (frame: EncodedFrame) => send(session, frame),
  });
  session.waits = waits;
  return {
    ...(welcome.capabilities.includes(EXACT_STOP_CAPABILITY) && {
      stopExact: (id: number) => stopExact(session, id),
    }),
    observeInput: waits.read,
    identity: {
      isProtected: session.controller !== undefined,
      instance: welcome.holder.instance,
      pid: welcome.holder.pid,
      startedAt: welcome.holder.startedAt,
      replayBytes: welcome.replayBytes,
      build: welcome.build,
    },
    held,
    spawn: (request: TerminalSpawn) => spawn(session, request),
    inputRefusal: (byteLength: number): InputRefusal | undefined => writeRefusalNow(session, byteLength),
    write: (id: number, bytes: Uint8Array): WriteOutcome => {
      waits.invalidate(id);
      return send(session, encodeWrite({ id, bytes }));
    },
    resize: (id: number, size: GridSize): void => {
      waits.invalidate(id);
      sendControl(session, encodeResize({ id, ...size }));
    },
    signal: (id: number, name: SeatSignal): void => signal(session, id, name),
    checkpoint: (id: number, drawn: ScreenCheckpoint): void => {
      if (canCheckpoint) {
        checkpoint(session, id, drawn);
      }
    },
    release: (id: number): void => {
      waits.invalidate(id);
      sendControl(session, encodeRelease({ id }));
    },
    detach: (): void => {
      void detachWithDeadline(session, DEFAULT_DETACH_DRAIN_MS).catch((error: unknown) => {
        session.logger.warn("draining holder detach failed", { error: String(error) });
      });
    },
    detachAndDrain: (deadlineMs: number): Promise<void> => detachWithDeadline(session, deadlineMs),
  };
}
