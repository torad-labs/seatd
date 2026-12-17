import { isProcessNumber } from "./kill-answers.ts";
import type { Read } from "./process-facts.port.ts";
import type {
  Delivery,
  ExactProcess,
  GroupPresence,
  PidOnly,
  Presence,
  ProcessSignals,
  SessionChild,
} from "./process-signals.port.ts";
import { parseProcessStart } from "./process-start.ts";

/** One process of the memory host: its life, and the group it is in. */
interface MemoryProcess {
  readonly life: ExactProcess;
  readonly group: number;
}

/** A signal the memory host took: to one process, or to a group. */
interface SentSignal {
  readonly target: "process" | "group";
  readonly id: number;
  readonly signal: string;
}

/** The host's processes in memory: each life of a pid starts later than the one before it. */
interface ProcessSignalsMemory extends ProcessSignals {
  /** A process starts with `pid`, in `group` (its own by default), after any other that had the pid. */
  run(pid: number, options?: { readonly group?: number }): ExactProcess;
  /** The process with `pid` ends. */
  end(pid: number): void;
  /** The host stops answering for `pid`: whether a process has it, and which, cannot be read. */
  obscure(pid: number): void;
  /** The host answers for `pid` again. */
  reveal(pid: number): void;
  /** Every signal the host took, in order. */
  readonly sent: readonly SentSignal[];
}

interface MemoryState {
  readonly processes: Map<number, MemoryProcess>;
  readonly obscured: Set<number>;
  readonly sent: SentSignal[];
  started: number;
}

function startOf(count: number): ExactProcess["start"] {
  const start = parseProcessStart(String(count));
  if (start === undefined) {
    throw new Error(`${count} is not a process start`);
  }
  return start;
}

function presenceIn(state: MemoryState, target: ExactProcess | PidOnly): Presence {
  if (!isProcessNumber(target.pid) || state.obscured.has(target.pid)) {
    return "unknown";
  }
  const running = state.processes.get(target.pid);
  if (running === undefined) {
    return "gone";
  }
  if (target.start === undefined) {
    return "unknown";
  }
  if (running.life.start !== target.start) {
    return "gone";
  }
  return "alive";
}

function lifeIn(state: MemoryState, pid: number): Read<ExactProcess> {
  if (!isProcessNumber(pid) || state.obscured.has(pid)) {
    return { kind: "unreadable", reason: "the memory host does not answer for it" };
  }
  const running = state.processes.get(pid);
  if (running === undefined) {
    return { kind: "absent" };
  }
  return { kind: "known", value: running.life };
}

function groupIn(state: MemoryState, pgid: number): GroupPresence {
  if (!isProcessNumber(pgid) || state.obscured.has(pgid)) {
    return "unknown";
  }
  for (const running of state.processes.values()) {
    if (running.group === pgid) {
      return "known";
    }
  }
  return "gone";
}

function signalGroupIn(
  state: MemoryState,
  sending: { readonly member: ExactProcess; readonly pgid: number; readonly signal: string },
): Delivery {
  const { member, pgid, signal } = sending;
  const presence = presenceIn(state, member);
  if (presence !== "alive") {
    return presence;
  }
  if (state.processes.get(member.pid)?.group !== pgid) {
    return "refused";
  }
  state.sent.push({ target: "group", id: pgid, signal });
  return "sent";
}

/** A memory host whose processes a test starts, ends and hides from reads. */
export function createProcessSignalsMemory(): ProcessSignalsMemory {
  const state: MemoryState = { processes: new Map(), obscured: new Set(), sent: [], started: 0 };
  return {
    sent: state.sent,
    run: (pid: number, options: { readonly group?: number } = {}): ExactProcess => {
      state.started += 1;
      const life = { pid, start: startOf(state.started) };
      state.processes.set(pid, { life, group: options.group ?? pid });
      return life;
    },
    end: (pid: number): void => {
      state.processes.delete(pid);
    },
    obscure: (pid: number): void => {
      state.obscured.add(pid);
    },
    reveal: (pid: number): void => {
      state.obscured.delete(pid);
    },
    lifeOf: (pid: number): Read<ExactProcess> => lifeIn(state, pid),
    presenceOf: (target: ExactProcess | PidOnly): Presence => presenceIn(state, target),
    signal: (target: ExactProcess, signal: string): Delivery => {
      const presence = presenceIn(state, target);
      if (presence !== "alive") {
        return presence;
      }
      state.sent.push({ target: "process", id: target.pid, signal });
      return "sent";
    },
    groupPresenceOf: (pgid: number): GroupPresence => groupIn(state, pgid),
    signalGroupOf: (
      member: ExactProcess,
      group: { readonly pgid: number; readonly signal: string },
    ): Delivery => signalGroupIn(state, { member, ...group }),
    signalChildGroup: (child: SessionChild, signal: string): Delivery => {
      if (child.exitCode !== null || child.signalCode !== null) {
        return "gone";
      }
      const group = groupIn(state, child.pid);
      if (group !== "known") {
        return group;
      }
      state.sent.push({ target: "group", id: child.pid, signal });
      return "sent";
    },
  };
}

export type { ProcessSignalsMemory };
