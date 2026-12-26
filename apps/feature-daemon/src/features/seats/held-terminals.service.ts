import type { BuildIdentity } from "@seatd/protocol/build-identity";
import { err, ok, type Result } from "#kernel/result.ts";
import { SEAT_TERMINAL_NAME, seatTerminalEnv } from "#kernel/seat-terminal-env.ts";
import { claim, dropUnclaimed, replayOffset } from "./held-terminal-claims.service.ts";
import { clearRetry, createEntry, finish, forget, type Holding } from "./held-terminal-entries.service.ts";
import type { HeldTerminalsDeps, HoldingLimits } from "./held-terminals.port.ts";
import { bind, openLink } from "./holder-link.service.ts";
import { holderProcessOf } from "./holder-presence.service.ts";
import type { HolderProcess } from "./holder-process.types.ts";
import type { HoldingListener, SeatHolding, TakenTerminal } from "./seat-holding.port.ts";
import type { ProcessSpawnFailure, ProcessSpec, SeatLauncher, SeatProcess } from "./seat-launcher.port.ts";
import type { ScreenDrawing } from "./seat-screens.port.ts";
import { writeSeatTag } from "./seat-tag.policy.ts";
import type { HeldTerminal, TerminalSpawn } from "./terminal-holder.port.ts";
import type { TerminalWaitObservation } from "./terminal-wait.port.ts";

/*
 * The seat processes the terminal holder keeps, driven over one connection at a time
 * (20-terminal-holder.md section 6). Each process is a terminal the holder holds: what this daemon
 * writes goes to the holder, and what the terminal reads comes back as the connection's events. When
 * the connection drops, this reconnects, and decides from what the holder still lists which processes
 * lived through it (section 6.4).
 */

const UNREACHABLE = "the terminal holder is unreachable";
const HANDED_OVER = "this daemon has handed its seats to the terminal holder for the next one";

function terminalSpawnOf(spec: ProcessSpec): TerminalSpawn {
  return {
    argv: [...(spec.scope?.argvPrefix ?? []), spec.executable, ...spec.args],
    cwd: spec.cwd,
    env: seatTerminalEnv(spec.env),
    size: spec.size,
    terminalName: SEAT_TERMINAL_NAME,
    tag: writeSeatTag({
      ...spec.owner,
      executable: spec.executable,
      args: spec.args,
      cwd: spec.cwd,
      env: spec.env,
    }),
  };
}

function takenOf(holding: Holding, terminal: HeldTerminal): TakenTerminal {
  const entry = createEntry(holding, terminal);
  entry.offset = replayOffset(terminal);
  if (terminal.exit !== undefined) {
    finish(entry, terminal.exit);
  }
  return { terminal, process: entry.process };
}

async function takeOver(
  holding: Holding,
): Promise<Result<readonly TakenTerminal[], { readonly reason: string }>> {
  const { state, deps } = holding;
  const { link, events } = openLink(holding);
  const connected = await deps.holder.connect(events);
  if (!connected.ok) {
    state.link = undefined;
    return err({ reason: connected.error.reason });
  }
  const connection = connected.value;
  const { identity } = connection;
  deps.logger.info("connected to the terminal holder", {
    instance: identity.instance,
    pid: identity.pid,
    startedAt: identity.startedAt,
    replayBytes: identity.replayBytes,
    heldTerminals: connection.held.length,
  });
  state.instance = identity.instance;
  state.holderProcess = holderProcessOf(holding, identity.pid);
  const taken = connection.held.map((terminal) => takenOf(holding, terminal));
  bind(holding, { link, connection });
  return ok(taken);
}

async function spawn(holding: Holding, spec: ProcessSpec): Promise<Result<SeatProcess, ProcessSpawnFailure>> {
  const { connection, isDetached } = holding.state;
  if (isDetached) {
    return err({ kind: "launchFailed", reason: HANDED_OVER });
  }
  if (connection === undefined) {
    return err({ kind: "launchFailed", reason: UNREACHABLE });
  }
  if (connection.identity.isProtected === false && spec.owner.isolation !== undefined) {
    return err({
      kind: "launchFailed",
      reason:
        "this isolated launch needs a protected holder; use an upgraded holder without stopping existing terminals",
    });
  }
  const { state } = holding;
  // A terminal's id names it only within one life of the holder: one answered after a new life began is not its.
  const { instance } = state;
  state.pendingSpawns += 1;
  const started = await connection.spawn(terminalSpawnOf(spec));
  state.pendingSpawns -= 1;
  if (!started.ok) {
    dropUnclaimed(holding);
    return err({ kind: "launchFailed", ...started.error });
  }
  if (state.isDetached) {
    dropUnclaimed(holding);
    return err({ kind: "launchFailed", reason: HANDED_OVER });
  }
  if (state.instance !== instance) {
    dropUnclaimed(holding);
    return err({
      kind: "launchFailed",
      reason: "the terminal holder restarted while the spawn was answered",
    });
  }
  if (
    state.connection !== connection &&
    state.connection !== undefined &&
    !state.connection.held.some((held) => held.id === started.value.id)
  ) {
    dropUnclaimed(holding);
    return err({ kind: "launchFailed", reason: "the terminal ended during holder reconnect" });
  }
  const claimed = ok(claim(holding, createEntry(holding, started.value)));
  dropUnclaimed(holding);
  return claimed;
}

function checkpoint(holding: Holding, process: SeatProcess, drawing: ScreenDrawing): void {
  const entry = holding.state.byProcess.get(process);
  const { connection, isDetached } = holding.state;
  if (entry?.offset === undefined || connection === undefined || isDetached || entry.hasExited) {
    return;
  }
  connection.checkpoint(entry.id, { offset: entry.offset, size: drawing.size, screen: drawing.screen });
}

function detach(holding: Holding): void {
  const { state } = holding;
  if (state.isDetached) {
    return;
  }
  state.isDetached = true;
  clearRetry(holding);
  const previous = state.connection;
  state.connection = undefined;
  state.link = undefined;
  previous?.detach();
}

async function detachAndDrain(holding: Holding, deadlineMs: number): Promise<void> {
  const { state } = holding;
  if (state.isDetached) {
    return;
  }
  state.isDetached = true;
  clearRetry(holding);
  const previous = state.connection;
  state.connection = undefined;
  state.link = undefined;
  if (previous === undefined) {
    return;
  }
  if (previous.detachAndDrain !== undefined) {
    await previous.detachAndDrain(deadlineMs);
    return;
  }
  previous.detach();
}

async function observeInput(
  holding: Holding,
  pid: number,
  startIdentity: string,
  cpuTicks: number,
): Promise<TerminalWaitObservation> {
  const { state } = holding;
  const { connection, instance } = state;
  const matches = [...state.entries.values()].filter(
    (candidate) => candidate.process.pid === pid && !candidate.hasExited,
  );
  const [entry] = matches;
  const unknown = (): TerminalWaitObservation => ({
    sampledAt: holding.deps.clock.now(),
    cpuTicks: null,
    hasTerminalInputWait: false,
    reason: "No matching live holder connection can observe this terminal leader.",
  });
  if (
    state.isDetached ||
    matches.length !== 1 ||
    entry === undefined ||
    connection?.observeInput === undefined ||
    instance !== connection.identity.instance
  ) {
    return unknown();
  }
  const observed = await connection.observeInput({ id: entry.id, pid, startIdentity, cpuTicks });
  if (
    state.isDetached ||
    state.connection !== connection ||
    state.instance !== instance ||
    state.entries.get(entry.id) !== entry ||
    entry.hasExited
  ) {
    return unknown();
  }
  return observed;
}

export const DEFAULT_HOLDING_LIMITS: HoldingLimits = Object.freeze({
  reconnectWindowMs: 10_000,
  retryMs: 250,
  backgroundRetryMs: 1000,
});

export interface HeldTerminals extends SeatHolding {
  readonly instance: string | undefined;
  /** The connected holder's build: null for a holder too old to name it, undefined while none is connected. */
  readonly holderBuild: BuildIdentity | null | undefined;
  /** The process of the holder that answered last, kept through an outage; undefined until one has answered. */
  readonly holderProcess: HolderProcess | undefined;
  observeInput(
    pid: number,
    startIdentity: string,
    options: { readonly cpuTicks: number },
  ): Promise<TerminalWaitObservation>;
  /** The launcher the seat service starts processes through: each one on a terminal the holder holds. */
  readonly launcher: SeatLauncher;
}

export function createHeldTerminals(deps: HeldTerminalsDeps): HeldTerminals {
  const holding: Holding = {
    deps,
    state: {
      link: undefined,
      connection: undefined,
      instance: undefined,
      holderProcess: undefined,
      entries: new Map(),
      byProcess: new Map(),
      released: new Set(),
      left: new Set(),
      pendingSpawns: 0,
      unclaimed: new Map(),
      untracked: new Set(),
      outage: undefined,
      retry: undefined,
      isConnecting: false,
      isDetached: false,
      listener: undefined,
    },
  };
  return {
    get instance(): string | undefined {
      return holding.state.instance;
    },
    get holderBuild(): BuildIdentity | null | undefined {
      const { connection } = holding.state;
      if (connection === undefined) {
        return undefined;
      }
      return connection.identity.build ?? null;
    },
    get holderProcess(): HolderProcess | undefined {
      return holding.state.holderProcess;
    },
    observeInput: (pid: number, identity: string, options: { readonly cpuTicks: number }) =>
      observeInput(holding, pid, identity, options.cpuTicks),
    launcher: { spawn: (spec: ProcessSpec) => spawn(holding, spec) },
    listen: (listener: HoldingListener): void => {
      holding.state.listener = listener;
    },
    takeOver: () => takeOver(holding),
    leave: (process: SeatProcess): void => {
      const entry = holding.state.byProcess.get(process);
      if (entry !== undefined) {
        holding.state.left.add(entry.id);
        forget(holding, entry);
      }
    },
    checkpoint: (process: SeatProcess, drawing: ScreenDrawing): void => checkpoint(holding, process, drawing),
    detach: (): void => detach(holding),
    detachAndDrain: (deadlineMs: number): Promise<void> => detachAndDrain(holding, deadlineMs),
  };
}
