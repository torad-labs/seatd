import type { ProcessStart } from "@seatd/host/process-start";
import { err, ok, type Result } from "#kernel/result.ts";
import type {
  CheckpointOrder,
  GridSize,
  SpawnedTerminal,
  SpawnOrder,
  TerminalExit,
  TerminalObserver,
  TerminalRefusal,
  TerminalSignal,
  TerminalSnapshot,
} from "./terminal.types.ts";
import { createExitGate, type ExitGate } from "./terminal-exit-gate.service.ts";
import type { LaunchedTerminal } from "./terminal-launcher.port.ts";
import { createTerminalReplay } from "./terminal-replay.service.ts";
import type { TerminalTable, TerminalTableDeps } from "./terminal-table.port.ts";
import {
  closeTerminal,
  isRunning,
  observeInput,
  settleExitWaiters,
  signalTerminalSafely,
  type TableState,
  type TerminalEntry,
  visibleTerminal,
} from "./terminal-table-state.service.ts";

/*
 * The terminal table (doc 20 section 2): every terminal the holder keeps, by id, from its spawn to its release.
 * Each terminal's exit goes through its exit gate, which reports it after the terminal's last output.
 */

/** Terminal ids are unsigned 32-bit integers from 1. */
const MAX_TERMINAL_ID = 0xff_ff_ff_ff;

function _refusal(reason: string): Result<never, TerminalRefusal> {
  return err({ reason });
}

function _reasonOf(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
}

function _chunkRead(state: TableState, id: number, chunk: Uint8Array): void {
  const entry = state.entries.get(id);
  if (entry === undefined) {
    return;
  }
  entry.replay.chunkRead(chunk);
  if (!entry.isReleased) {
    state.observer?.chunkRead(id, chunk);
  }
}

function _processEnded(state: TableState, entry: TerminalEntry, exit: TerminalExit): void {
  entry.exitGate.processEnded(exit);
  if (entry.isReleased) {
    state.entries.delete(entry.id);
  }
  settleExitWaiters(state);
}

/** The next free id. Ids are never reused while a terminal holds them, and wrap past the largest. */
function _allocateId(state: TableState): number {
  while (state.entries.has(state.nextId)) {
    state.nextId = (state.nextId % MAX_TERMINAL_ID) + 1;
  }
  const id = state.nextId;
  state.nextId = (state.nextId % MAX_TERMINAL_ID) + 1;
  return id;
}

async function _spawn(
  state: TableState,
  order: SpawnOrder,
  options: { canLaunch(): boolean },
): Promise<Result<SpawnedTerminal, TerminalRefusal>> {
  if (state.isStopping || !options.canLaunch()) {
    return _refusal("the holder is stopping and starts nothing");
  }
  const id = _allocateId(state);
  const exitGate = createExitGate({
    clock: state.deps.clock,
    report: (exit: TerminalExit): void => state.observer?.exited(id, exit),
  });
  state.pendingLaunches += 1;
  try {
    const launched = await state.deps.launcher.launch(order, {
      canLaunch: (): boolean => !state.isStopping && options.canLaunch(),
      chunkRead: (chunk: Uint8Array): void => _chunkRead(state, id, chunk),
      outputEnded: (): void => exitGate.outputDone(),
    });
    if (!launched.ok) {
      return _refusal(launched.error.reason);
    }
    const entry = _register(state, order, { id, exitGate, launched: launched.value });
    if (state.isStopping || !options.canLaunch()) {
      entry.exitGate.cancel();
      closeTerminal(state, entry);
      signalTerminalSafely(state, entry, { signal: "SIGKILL" });
      entry.isReleased = true;
      return _refusal("the holder stopped while the process was starting");
    }
    return ok({ id, pid: entry.pid });
  } finally {
    state.pendingLaunches -= 1;
    settleExitWaiters(state);
  }
}

function _register(
  state: TableState,
  order: SpawnOrder,
  prepared: { readonly id: number; readonly exitGate: ExitGate; readonly launched: LaunchedTerminal },
): TerminalEntry {
  const { id, exitGate, launched } = prepared;
  const identity = state.deps.facts?.identity(launched.pid);
  let start: ProcessStart | undefined;
  if (identity?.kind === "known") {
    ({ start } = identity.value);
  }
  const entry: TerminalEntry = {
    id,
    pid: launched.pid,
    start,
    tag: order.tag,
    spawnedAt: state.deps.clock.now(),
    launched,
    replay: createTerminalReplay({ capBytes: state.deps.replayBytes, size: order.size }),
    exitGate,
    size: order.size,
    isClosed: false,
    isReleased: false,
  };
  state.entries.set(id, entry);
  void launched.exited.then(
    (exit: TerminalExit): void => _processEnded(state, entry, exit),
    (failure: unknown): void =>
      state.deps.logger.error("a terminal's exit could not be read", { id, failure }),
  );
  return entry;
}

/** An open terminal a reader may see, or why it cannot take bytes or a size. */
function _open(state: TableState, id: number): Result<TerminalEntry, TerminalRefusal> {
  const entry = visibleTerminal(state, id);
  if (entry === undefined) {
    return _refusal(`no terminal ${id} is held`);
  }
  if (entry.isClosed) {
    return _refusal(`terminal ${id} is closed`);
  }
  return ok(entry);
}

function _signal(state: TableState, id: number, signal: TerminalSignal): Result<void, TerminalRefusal> {
  const entry = visibleTerminal(state, id);
  if (entry === undefined) {
    return _refusal(`no terminal ${id} is held`);
  }
  if (!isRunning(entry)) {
    return _refusal(`terminal ${id}'s process has ended, and its pid may be another process's now`);
  }
  entry.launched.signal(signal);
  return ok();
}

async function _stopExact(state: TableState, id: number): Promise<Result<void, TerminalRefusal>> {
  const entry = visibleTerminal(state, id);
  if (entry === undefined) {
    return _refusal(`no terminal ${id} is held`);
  }
  if (!isRunning(entry)) {
    return _refusal(`terminal ${id}'s process has ended`);
  }
  if (entry.launched.stopExact === undefined) {
    return _refusal(`terminal ${id}'s launcher cannot kill the process by its handle`);
  }
  try {
    return await entry.launched.stopExact();
  } catch (error: unknown) {
    state.deps.logger.warn("an exact stop failed", { id, pid: entry.pid, reason: _reasonOf(error) });
    return _refusal(`the kill failed: ${_reasonOf(error)}`);
  }
}

function _release(state: TableState, id: number): Result<void, TerminalRefusal> {
  const entry = visibleTerminal(state, id);
  if (entry === undefined) {
    return _refusal(`no terminal ${id} is held`);
  }
  entry.exitGate.cancel();
  closeTerminal(state, entry);
  if (isRunning(entry)) {
    entry.isReleased = true;
  } else {
    state.entries.delete(id);
  }
  return ok();
}

function _snapshotOf(entry: TerminalEntry): TerminalSnapshot {
  return {
    id: entry.id,
    pid: entry.pid,
    size: entry.size,
    tag: entry.tag,
    spawnedAt: entry.spawnedAt,
    offset: entry.replay.offset(),
    exit: entry.exitGate.reportedExit(),
    replay: entry.replay.snapshot(),
  };
}

function _initialState(deps: TerminalTableDeps): TableState {
  return {
    deps,
    entries: new Map(),
    observer: undefined,
    nextId: 1,
    isStopping: false,
    pendingLaunches: 0,
    pendingWaits: 0,
    exitWaiters: [],
  };
}

export type { TerminalTable, TerminalTableDeps } from "./terminal-table.port.ts";

export function createTerminalTable(deps: TerminalTableDeps): TerminalTable {
  const state = _initialState(deps);
  return {
    observe: (observer: TerminalObserver | undefined): void => {
      state.observer = observer;
    },
    spawn: (order: SpawnOrder, options = { canLaunch: (): boolean => true }) => _spawn(state, order, options),
    observeInput: (id: number, options: { readonly pid: number; readonly startIdentity: string }) =>
      observeInput(state, id, options),
    write: (id: number, bytes: Uint8Array): Result<void, TerminalRefusal> => {
      const open = _open(state, id);
      if (open.ok) {
        open.value.launched.write(bytes);
        return ok();
      }
      return open;
    },
    resize: (id: number, size: GridSize): Result<void, TerminalRefusal> => {
      const open = _open(state, id);
      if (open.ok) {
        open.value.size = size;
        open.value.replay.resized(size);
        open.value.launched.resize(size);
        return ok();
      }
      return open;
    },
    signal: (id: number, signal: TerminalSignal): Result<void, TerminalRefusal> => _signal(state, id, signal),
    stopExact: (id: number): Promise<Result<void, TerminalRefusal>> => _stopExact(state, id),
    checkpoint: (id: number, order: CheckpointOrder): Result<void, TerminalRefusal> => {
      const entry = visibleTerminal(state, id);
      if (entry === undefined) {
        return _refusal(`no terminal ${id} is held`);
      }
      return entry.replay.checkpoint(order);
    },
    release: (id: number): Result<void, TerminalRefusal> => _release(state, id),
    liveStarts: (): ReadonlyMap<number, ProcessStart | undefined> => {
      const starts = new Map<number, ProcessStart | undefined>();
      for (const entry of state.entries.values()) {
        if (isRunning(entry)) {
          starts.set(entry.pid, entry.start);
        }
      }
      return starts;
    },
    snapshot: (): readonly TerminalSnapshot[] =>
      [...state.entries.values()]
        .filter((entry: TerminalEntry): boolean => !entry.isReleased)
        .map(_snapshotOf),
    closeAll: (): void => {
      state.isStopping = true;
      for (const entry of state.entries.values()) {
        closeTerminal(state, entry);
      }
    },
    killRemaining: (): void => {
      for (const entry of [...state.entries.values()].filter(isRunning)) {
        signalTerminalSafely(state, entry, { signal: "SIGKILL" });
      }
    },
    allExited: (): Promise<void> =>
      new Promise<void>((settle: () => void): void => {
        state.exitWaiters.push(settle);
        settleExitWaiters(state);
      }),
  };
}
