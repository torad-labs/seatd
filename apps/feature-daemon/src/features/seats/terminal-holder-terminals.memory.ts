import type { BuildIdentity } from "@seatd/protocol/build-identity";
import type { GridSize } from "#kernel/grid-size.ts";
import { err, ok, type Result } from "#kernel/result.ts";
import type { SeatExit, SeatSignal } from "./seat.types.ts";
import type {
  HeldTerminal,
  HolderEvents,
  HolderIdentity,
  ScreenCheckpoint,
  StartedTerminal,
  TerminalSpawn,
} from "./terminal-holder.port.ts";
import {
  checkpointRefusal,
  dropCovered,
  type ReplayState,
  replayOf,
  trimToCap,
} from "./terminal-holder-replay.memory.ts";

/*
 * The terminals the memory holder holds, and the one controller it answers (20-terminal-holder.md
 * section 4): each terminal's process, what it read, how it ends, and what the controller hears of it.
 */

/** The exit a process gets when its terminal closes under it, as a real terminal's hang-up gives. */
export const HUNG_UP: SeatExit = { code: undefined, signal: "SIGHUP" };

/** What one held terminal keeps, beside what the test reads. */
export interface TerminalState {
  readonly id: number;
  readonly pid: number;
  readonly spawn: TerminalSpawn;
  readonly spawnedAt: number;
  size: GridSize;
  exit: SeatExit | undefined;
  readonly written: Uint8Array[];
  readonly signals: SeatSignal[];
  checkpoint: ScreenCheckpoint | undefined;
  isOpen: boolean;
  readonly replay: ReplayState;
}

/** The connected controller: its events, and whether it still listens. */
export interface Controller {
  readonly events: HolderEvents;
  isOpen: boolean;
}

export interface HolderState {
  readonly options: TerminalHolderMemoryOptions;
  readonly terminals: Map<number, TerminalState>;
  identity: HolderIdentity;
  life: number;
  nextId: number;
  nextPid: number;
  controller: Controller | undefined;
  connections: number;
  isReachable: boolean;
  isUp: boolean;
  spawnFailure: string | undefined;
}

export function live(state: HolderState): Controller | undefined {
  const { controller } = state;
  if (controller?.isOpen === true) {
    return controller;
  }
  return undefined;
}

/** The holder's identity in its life `life`, as its welcome gives it. */
export function identityOf(options: TerminalHolderMemoryOptions, life: number): HolderIdentity {
  return {
    instance: `memory-holder-${life}`,
    pid: options.holderPid + life - 1,
    startedAt: options.now(),
    replayBytes: options.replayBytes,
    build: options.build,
  };
}

export function heldOf(terminal: TerminalState): HeldTerminal {
  return {
    id: terminal.id,
    pid: terminal.pid,
    size: terminal.size,
    tag: terminal.spawn.tag,
    spawnedAt: terminal.spawnedAt,
    offset: terminal.replay.endOffset,
    exit: terminal.exit,
    replay: replayOf(terminal.replay),
  };
}

export function endTerminal(
  state: HolderState,
  ended: { readonly terminal: TerminalState; readonly exit: SeatExit },
): void {
  const { terminal, exit } = ended;
  if (terminal.exit !== undefined) {
    return;
  }
  terminal.exit = exit;
  live(state)?.events.exited(terminal.id, exit);
}

export function emitOutput(
  state: HolderState,
  read: { readonly terminal: TerminalState; readonly chunk: Uint8Array; readonly isEvicted?: boolean },
): void {
  const { terminal, chunk } = read;
  if (terminal.exit !== undefined || !terminal.isOpen || chunk.byteLength === 0) {
    return;
  }
  const { replay } = terminal;
  replay.endOffset += chunk.byteLength;
  replay.entries.push({ kind: "output", bytes: chunk, endOffset: replay.endOffset });
  replay.heldBytes += chunk.byteLength;
  trimToCap(replay, state.options.replayBytes);
  if (read.isEvicted === true) {
    live(state)?.events.outputGap?.(terminal.id);
  } else {
    live(state)?.events.output(terminal.id, chunk);
  }
}

export function resizeTerminal(terminal: TerminalState, size: GridSize): void {
  terminal.size = size;
  const { replay } = terminal;
  const last = replay.entries.at(-1);
  if (last?.kind === "resize" && last.atOffset === replay.endOffset) {
    replay.entries[replay.entries.length - 1] = { ...last, size };
    return;
  }
  replay.entries.push({ kind: "resize", size, atOffset: replay.endOffset });
}

export function takeCheckpoint(terminal: TerminalState, checkpoint: ScreenCheckpoint): void {
  const { replay } = terminal;
  if (checkpointRefusal(replay, checkpoint.offset) !== undefined) {
    return;
  }
  dropCovered(replay, checkpoint.offset);
  replay.checkpoint = checkpoint.screen;
  replay.checkpointOffset = checkpoint.offset;
  replay.baseSize = checkpoint.size;
  replay.startOffset = checkpoint.offset;
  replay.isTruncated = false;
  terminal.checkpoint = checkpoint;
}

export function startTerminal(
  state: HolderState,
  spawn: TerminalSpawn,
): Result<StartedTerminal, { reason: string }> {
  if (state.spawnFailure !== undefined) {
    const reason = state.spawnFailure;
    state.spawnFailure = undefined;
    return err({ reason });
  }
  const terminal: TerminalState = {
    id: state.nextId,
    pid: state.nextPid,
    spawn,
    spawnedAt: state.options.now(),
    size: spawn.size,
    exit: undefined,
    written: [],
    signals: [],
    checkpoint: undefined,
    isOpen: true,
    replay: {
      baseSize: spawn.size,
      checkpoint: undefined,
      checkpointOffset: undefined,
      entries: [],
      heldBytes: 0,
      startOffset: 0,
      endOffset: 0,
      isTruncated: false,
    },
  };
  state.nextId += 1;
  state.nextPid += 1;
  state.terminals.set(terminal.id, terminal);
  return ok({ id: terminal.id, pid: terminal.pid });
}

/** Closes a terminal and forgets it. A process still running hangs up, with no controller to hear it. */
export function releaseTerminal(state: HolderState, id: number): void {
  const terminal = state.terminals.get(id);
  if (terminal === undefined) {
    return;
  }
  terminal.isOpen = false;
  terminal.exit ??= HUNG_UP;
  state.terminals.delete(id);
}

export function signalTerminal(
  state: HolderState,
  signaled: { readonly id: number; readonly signal: SeatSignal },
): boolean {
  const { id, signal } = signaled;
  const terminal = state.terminals.get(id);
  if (terminal === undefined || terminal.exit !== undefined) {
    return false;
  }
  terminal.signals.push(signal);
  if (signal === "SIGKILL") {
    endTerminal(state, { terminal, exit: { code: undefined, signal } });
  }
  return true;
}

export interface TerminalHolderMemoryOptions {
  /** The pid the first terminal's process gets. Pids count up across the holder's lives. */
  readonly firstPid: number;
  /** The pid of the holder's first life. Each life after it gets the next. */
  readonly holderPid: number;
  /** `SEATD_HOLDER_REPLAY_BYTES`. */
  readonly replayBytes: number;
  /** Wall time in ms. */
  now(): number;
  /** The build its welcome names; absent, a holder too old to name one. */
  readonly build?: BuildIdentity | undefined;
}
