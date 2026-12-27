import type { ProcessStart } from "@seatd/host/process-start";
import type { JsonValue } from "#kernel/json-value.ts";
import type { GridSize, TerminalObserver, TerminalSignal } from "./terminal.types.ts";
import type { ExitGate } from "./terminal-exit-gate.service.ts";
import type { LaunchedTerminal } from "./terminal-launcher.port.ts";
import type { TerminalReplay } from "./terminal-replay.service.ts";
import type { TerminalTableDeps } from "./terminal-table.port.ts";
import type { TerminalWaitObservation } from "./terminal-wait.port.ts";

const MAX_PENDING_WAITS = 64;

function describeError(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
}

export interface TerminalEntry {
  readonly id: number;
  readonly pid: number;
  readonly start: ProcessStart | undefined;
  readonly tag: JsonValue;
  readonly spawnedAt: number;
  readonly launched: LaunchedTerminal;
  readonly replay: TerminalReplay;
  readonly exitGate: ExitGate;
  size: GridSize;
  isClosed: boolean;
  /** Released while its process ran: hidden from every reader, and kept only until the process ends. */
  isReleased: boolean;
}

export interface TableState {
  readonly deps: TerminalTableDeps;
  readonly entries: Map<number, TerminalEntry>;
  observer: TerminalObserver | undefined;
  nextId: number;
  isStopping: boolean;
  pendingLaunches: number;
  pendingWaits: number;
  exitWaiters: (() => void)[];
}

/** A terminal a reader may see: held, and not released. */
export function visibleTerminal(state: TableState, id: number): TerminalEntry | undefined {
  const entry = state.entries.get(id);
  if (entry === undefined || entry.isReleased) {
    return undefined;
  }
  return entry;
}

export function isRunning(entry: TerminalEntry): boolean {
  return entry.exitGate.processExit() === undefined;
}

export function settleExitWaiters(state: TableState): void {
  if (state.pendingLaunches > 0 || [...state.entries.values()].some(isRunning)) {
    return;
  }
  for (const settle of state.exitWaiters.splice(0)) {
    settle();
  }
}

export function closeTerminal(state: TableState, entry: TerminalEntry): void {
  if (!entry.isClosed) {
    entry.isClosed = true;
    try {
      entry.launched.close();
    } catch (error: unknown) {
      state.deps.logger.warn("closing a terminal failed", {
        id: entry.id,
        pid: entry.pid,
        reason: describeError(error),
      });
    }
    // A closed terminal gives no more output, so an exit waiting for it is due now.
    entry.exitGate.outputDone();
  }
}

export function signalTerminalSafely(
  state: TableState,
  entry: TerminalEntry,
  options: { readonly signal: TerminalSignal },
): void {
  try {
    entry.launched.signal(options.signal);
  } catch (error: unknown) {
    state.deps.logger.warn("signaling a terminal failed", {
      id: entry.id,
      pid: entry.pid,
      signal: options.signal,
      reason: describeError(error),
    });
  }
}

export async function observeInput(
  state: TableState,
  id: number,
  options: { readonly pid: number; readonly startIdentity: string },
): Promise<TerminalWaitObservation> {
  const { pid, startIdentity } = options;
  const entry = visibleTerminal(state, id);
  const unknown = (reason: string): TerminalWaitObservation => ({
    sampledAt: state.deps.clock.now(),
    cpuTicks: null,
    hasTerminalInputWait: false,
    reason,
  });
  const unavailableReason = "The terminal leader is not live or has no readable owned-PTY evidence.";
  if (
    state.pendingWaits >= MAX_PENDING_WAITS ||
    entry === undefined ||
    entry.pid !== pid ||
    entry.isClosed ||
    !isRunning(entry) ||
    entry.launched.observeInput === undefined
  ) {
    return unknown(unavailableReason);
  }
  state.pendingWaits += 1;
  try {
    const answer = await entry.launched.observeInput(startIdentity);
    if (visibleTerminal(state, id) === entry && !entry.isClosed && isRunning(entry)) {
      return answer;
    }
    return unknown(unavailableReason);
  } catch (error: unknown) {
    state.deps.logger.warn("terminal input wait observation failed", { id, pid, error });
    return unknown(`The terminal input wait observation failed: ${describeError(error)}`);
  } finally {
    state.pendingWaits -= 1;
  }
}
