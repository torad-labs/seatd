import {
  type EncodedFrame,
  encodeCheckpoint,
  encodeDetach,
  encodeRelease,
  encodeResize,
  encodeSignal,
  encodeSpawn,
  encodeWrite,
} from "@seatd/holder-protocol/holder-encoders";
import type { WelcomeFields } from "@seatd/holder-protocol/holder-messages.types";
import { isHolderSignal, TERMINAL_WAIT_CAPABILITY } from "@seatd/holder-protocol/holder-protocol";
import type { SeatSignal } from "#features/seats/seat.types.ts";
import type {
  HeldTerminal,
  HolderConnection,
  ScreenCheckpoint,
  TerminalSpawn,
} from "#features/seats/terminal-holder.port.ts";
import type { GridSize } from "#kernel/grid-size.ts";
import { err } from "#kernel/result.ts";
import { CONNECTION_ENDED, end, type Session, type SpawnAnswer, send } from "./holder-session-state.ts";
import { createHolderWaits } from "./holder-waits.ts";

/*
 * The connection a session answers once the holder has handed its terminals over (20-terminal-holder.md
 * section 4): the requests this daemon sends over it, each a frame.
 */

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

function spawn(session: Session, request: TerminalSpawn): Promise<SpawnAnswer> {
  if (session.phase.kind === "ended") {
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
  session.spawns.set(number, answered.resolve);
  send(session, frame);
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
  send(session, encodeSignal({ id, signal: name }));
}

export function connectionOf(
  session: Session,
  handed: { readonly welcome: WelcomeFields; readonly held: readonly HeldTerminal[] },
): HolderConnection {
  const { welcome, held } = handed;
  const waits = createHolderWaits({
    holderInstance: welcome.holder.instance,
    isSupported: welcome.capabilities.includes(TERMINAL_WAIT_CAPABILITY),
    clock: session.clock,
    send: (frame: EncodedFrame) => send(session, frame),
  });
  session.waits = waits;
  return {
    observeInput: waits.read,
    identity: {
      instance: welcome.holder.instance,
      pid: welcome.holder.pid,
      startedAt: welcome.holder.startedAt,
      replayBytes: welcome.replayBytes,
    },
    held,
    spawn: (request: TerminalSpawn) => spawn(session, request),
    write: (id: number, bytes: Uint8Array): void => {
      waits.invalidate(id);
      send(session, encodeWrite({ id, bytes }));
    },
    resize: (id: number, size: GridSize): void => {
      waits.invalidate(id);
      send(session, encodeResize({ id, ...size }));
    },
    signal: (id: number, name: SeatSignal): void => signal(session, id, name),
    checkpoint: (id: number, drawn: ScreenCheckpoint): void => checkpoint(session, id, drawn),
    release: (id: number): void => {
      waits.invalidate(id);
      send(session, encodeRelease({ id }));
    },
    detach: (): void => {
      session.isDetached = true;
      send(session, encodeDetach());
      end(session, "this daemon detached");
    },
  };
}
