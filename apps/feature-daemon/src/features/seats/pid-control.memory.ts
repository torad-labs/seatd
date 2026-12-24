import { createProcessSignalsMemory, type ProcessSignalsMemory } from "@seatd/host/process-signals.memory";
import type { Delivery } from "@seatd/host/process-signals.port";
import { parseProcessStart } from "@seatd/host/process-start";
import type { SeatSignal } from "./seat.types.ts";
import type { PidControl, PidIdentity, PidOnly, PidPresence, TreeStop } from "./seat-pipe.port.ts";
import type { ScopeStopOutcome } from "./seat-scopes.port.ts";

/** The start a process is named by, which this table always gave. */
function startNamed(target: PidIdentity): NonNullable<ReturnType<typeof parseProcessStart>> {
  const start = parseProcessStart(target.start);
  if (start === undefined) {
    throw new Error(`${target.start} is no start this table gave`);
  }
  return start;
}

/** The host's processes in memory, by pid, each with the start the host gave it. */
export interface PidControlMemory extends PidControl, TreeStop {
  /** A process starts with the pid, after any other that had it. */
  run(pid: number): void;
  /** The process with the pid ends. */
  end(pid: number): void;
  /** The host stops answering for the pid: whether a process has it, and which, cannot be read. */
  obscure(pid: number): void;
  /** Every signal a process was sent through this control, in order. */
  readonly signals: readonly { readonly pid: number; readonly signal: string }[];
}

/**
 * Process control over the memory host's processes, which a test may share with whatever else reads them. Each process
 * started here is dated by `now`. A process started nothing, so the stop of its tree is the hang-up it ends by.
 */
export function createPidControlMemory(
  host: { readonly lives?: ProcessSignalsMemory | undefined; now?(): number } = {},
): PidControlMemory {
  const lives = host.lives ?? createProcessSignalsMemory();
  const startedAt = new Map<string, number>();
  const signals: { readonly pid: number; readonly signal: string }[] = [];
  const lifeOf = (pid: number): string | undefined => {
    const life = lives.lifeOf(pid);
    if (life.kind !== "known") {
      return undefined;
    }
    return life.value.start;
  };
  const deliver = (target: PidIdentity, signal: string): Delivery => {
    const delivery = lives.signal({ pid: target.pid, start: startNamed(target) }, signal);
    if (delivery === "sent") {
      signals.push({ pid: target.pid, signal });
    }
    return delivery;
  };
  return {
    signals,
    run: (pid: number): void => {
      startedAt.set(lives.run(pid).start, host.now?.() ?? 0);
    },
    end: (pid: number): void => lives.end(pid),
    obscure: (pid: number): void => lives.obscure(pid),
    startOf: (pid: number): Promise<string | undefined> => Promise.resolve(lifeOf(pid)),
    startedAtMs: (pid: number): Promise<number | undefined> =>
      Promise.resolve(startedAt.get(lifeOf(pid) ?? "")),
    presenceOf: (target: PidIdentity | PidOnly): Promise<PidPresence> => {
      if (target.start === undefined) {
        return Promise.resolve(lives.presenceOf({ pid: target.pid }));
      }
      return Promise.resolve(lives.presenceOf({ pid: target.pid, start: startNamed(target) }));
    },
    signal: (target: PidIdentity, signal: SeatSignal): Promise<void> => {
      deliver(target, signal);
      return Promise.resolve();
    },
    stopTree: (root: PidIdentity): Promise<ScopeStopOutcome> => {
      const delivery = deliver(root, "SIGHUP");
      if (delivery === "sent") {
        return Promise.resolve("stopped");
      }
      if (delivery === "gone") {
        return Promise.resolve("gone");
      }
      return Promise.resolve("failed");
    },
  };
}
