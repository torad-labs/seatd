import { createProcessSignalsMemory, type ProcessSignalsMemory } from "@seatd/host/process-signals.memory";
import type { Delivery } from "@seatd/host/process-signals.port";
import { parseProcessStart } from "@seatd/host/process-start";
import type { SeatSignal } from "./seat.types.ts";
import type { PidControl, PidIdentity, PidOnly, PidPresence, TreeStop } from "./seat-pipe.port.ts";
import type { ScopeStopOutcome, SparedProcesses } from "./seat-scopes.port.ts";

/** The start a process is named by, which this table always gave. */
function startNamed(target: PidIdentity): NonNullable<ReturnType<typeof parseProcessStart>> {
  const start = parseProcessStart(target.start);
  if (start === undefined) {
    throw new Error(`${target.start} is no start this table gave`);
  }
  return start;
}

/** The outcome of a stop that sent each process of a tree its hang-up, from what became of each. */
function treeOutcome(deliveries: readonly Delivery[]): Exclude<ScopeStopOutcome, "gone"> {
  if (deliveries.every((delivery) => delivery === "sent" || delivery === "gone")) {
    return "stopped";
  }
  return "failed";
}

/** The host's processes in memory, by pid, each with the start the host gave it. */
export interface PidControlMemory extends PidControl, TreeStop {
  /** A process starts with the pid, after any other that had it, started by `parent` where one is named. */
  run(pid: number, parent?: number): void;
  /** The process with the pid ends. */
  end(pid: number): void;
  /** The host stops answering for the pid: whether a process has it, and which, cannot be read. */
  obscure(pid: number): void;
  /** Every signal a process was sent through this control, in order. */
  readonly signals: readonly { readonly pid: number; readonly signal: string }[];
}

/**
 * Process control over the memory host's processes, which a test may share with whatever else reads them. Every process
 * ends by a hang-up it is sent, so the stop of a tree is the hang-up of each process in it.
 */
export function createPidControlMemory(
  lives: ProcessSignalsMemory = createProcessSignalsMemory(),
): PidControlMemory {
  const parents = new Map<number, number>();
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
  /** The processes `parent` started and what those started, without the spared and anything below one. */
  const below = (parent: number, spared: ReadonlySet<number>): readonly PidIdentity[] =>
    [...parents]
      .filter(([pid, starter]) => starter === parent && !spared.has(pid))
      .flatMap(([pid]) => [{ pid, start: lifeOf(pid) ?? "" }, ...below(pid, spared)]);
  return {
    signals,
    run: (pid: number, parent?: number): void => {
      lives.run(pid);
      parents.delete(pid);
      if (parent !== undefined) {
        parents.set(pid, parent);
      }
    },
    end: (pid: number): void => lives.end(pid),
    obscure: (pid: number): void => lives.obscure(pid),
    startOf: (pid: number): Promise<string | undefined> => Promise.resolve(lifeOf(pid)),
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
    stopTree: (root: PidIdentity, spared: SparedProcesses): Promise<ScopeStopOutcome> => {
      const shown = lives.identity(root.pid);
      if (shown.kind === "absent" || (shown.kind === "known" && shown.value.start !== root.start)) {
        return Promise.resolve("gone");
      }
      const tree = [root, ...below(root.pid, new Set(spared().map(({ pid }) => pid)))];
      return Promise.resolve(treeOutcome(tree.map((each) => deliver(each, "SIGHUP"))));
    },
  };
}
