import type { KillAnswer } from "./kill-answers.ts";
import type { ProcessFact, ProcessFacts, ProcessIdentity, Read } from "./process-facts.port.ts";
import { processSignalsOver, type SignalKernel } from "./process-signal-rules.ts";
import type { ExactProcess, ProcessSignals } from "./process-signals.port.ts";
import { parseProcessStart } from "./process-start.ts";

/*
 * A host's kill(2) and process table in memory, read through the same rules as the running kernel's
 * (process-signal-rules.ts), so a test of seatd sees the answers a real host gives: a zombie the system still has and
 * the table shows exited, a live process the table shows no row of, a process of another user this user may not
 * signal, a host that stops answering.
 */

/**
 * One process of the memory host: its life, its group, whether it runs, has exited unreaped, or runs with no row the
 * table shows, and whose it is.
 */
interface MemoryProcess {
  readonly life: ExactProcess;
  readonly group: number;
  readonly state: "live" | "zombie" | "hidden";
  readonly isForeign: boolean;
}

/** A signal the memory host took: to one process, or to a group. */
interface SentSignal {
  readonly target: "process" | "group";
  readonly id: number;
  readonly signal: string;
}

/** The host's processes in memory: each life of a pid starts later than the one before it. */
interface ProcessSignalsMemory extends ProcessSignals {
  /**
   * A process starts with `pid`, in `group` (its own by default), after any other that had the pid. A foreign one
   * belongs to another user: this user may not signal it.
   */
  run(pid: number, options?: { readonly group?: number; readonly isForeign?: boolean }): ExactProcess;
  /** The process with `pid` ends and is reaped: the system has no process of the number. */
  end(pid: number): void;
  /** The process with `pid` exits and is not reaped: the system still has it, and the table shows its row exited. */
  exit(pid: number): void;
  /**
   * The table stops showing a row for the process with `pid`, live or exited, while it runs and takes signals: as
   * /proc mounted `hidepid` hides a process whose credentials changed, or as Linux shows a process whose first thread
   * exited while another runs, whose row reads exited with a thread still running.
   */
  hide(pid: number): void;
  /** The process with `pid` becomes another user's, as a program `pkexec` starts does: the same life, now a foreign one. */
  disown(pid: number): void;
  /** The host stops answering for `pid`: whether a process has it, and which, cannot be read. */
  obscure(pid: number): void;
  /** The host answers for `pid` again. */
  reveal(pid: number): void;
  /** What the process table alone shows of `pid`: absent for a process it hides, though the host still has it. */
  identity(pid: number): Read<ProcessIdentity>;
  /** Every signal the host took, in order. */
  readonly sent: readonly SentSignal[];
}

interface MemoryState {
  readonly processes: Map<number, MemoryProcess>;
  readonly obscured: Set<number>;
  readonly sent: SentSignal[];
  started: number;
}

/** The signals a memory process ends by; any other it takes and runs on. */
const ENDING_SIGNALS: ReadonlySet<string> = new Set(["SIGTERM", "SIGKILL", "SIGINT", "SIGHUP", "SIGQUIT"]);
const UNANSWERED: Read<never> = { kind: "unreadable", reason: "the memory host does not answer for it" };

function startOf(count: number): ExactProcess["start"] {
  const start = parseProcessStart(String(count));
  if (start === undefined) {
    throw new Error(`${count} is not a process start`);
  }
  return start;
}

/** A process takes a signal: one that ends it ends a running one, and a zombie takes every signal and stays. */
function deliver(
  state: MemoryState,
  delivery: { readonly running: MemoryProcess; readonly signal: string },
): void {
  const { running, signal } = delivery;
  if (running.state !== "zombie" && ENDING_SIGNALS.has(signal)) {
    state.processes.delete(running.life.pid);
  }
}

function killGroup(
  state: MemoryState,
  sending: { readonly pgid: number; readonly signal: string | 0 },
): Extract<KillAnswer, "taken" | "ESRCH" | "EPERM"> {
  const { pgid, signal } = sending;
  const members = [...state.processes.values()].filter((running) => running.group === pgid);
  if (members.length === 0) {
    return "ESRCH";
  }
  const reachable = members.filter((running) => !running.isForeign);
  if (reachable.length === 0) {
    return "EPERM";
  }
  if (signal !== 0) {
    state.sent.push({ target: "group", id: pgid, signal });
    for (const running of reachable) {
      deliver(state, { running, signal });
    }
  }
  return "taken";
}

function kill(
  state: MemoryState,
  sending: { readonly target: number; readonly signal: string | 0 },
): KillAnswer {
  const { target, signal } = sending;
  if (target < 0) {
    return killGroup(state, { pgid: -target, signal });
  }
  if (state.obscured.has(target)) {
    return "EACCES";
  }
  const running = state.processes.get(target);
  if (running === undefined) {
    return "ESRCH";
  }
  if (running.isForeign) {
    return "EPERM";
  }
  if (signal !== 0) {
    state.sent.push({ target: "process", id: target, signal });
    deliver(state, { running, signal });
  }
  return "taken";
}

/** What the table shows of a pid: a live process's fact, nothing for a zombie, a hidden process or no process. */
function factIn(state: MemoryState, pid: number): Read<ProcessFact> {
  if (state.obscured.has(pid)) {
    return UNANSWERED;
  }
  const running = state.processes.get(pid);
  if (running === undefined || running.state !== "live") {
    return { kind: "absent" };
  }
  return {
    kind: "known",
    value: {
      ...running.life,
      parent: 1,
      terminal: 0,
      group: running.group,
      foregroundGroup: 0,
      isSessionLeader: false,
      run: "sleeping",
      cpuTicks: 0,
      command: "memory",
    },
  };
}

/** Whether the table shows a pid's row exited and unreaped: a zombie's, which a host that stopped answering hides. */
function isExitedIn(state: MemoryState, pid: number): boolean {
  return !state.obscured.has(pid) && state.processes.get(pid)?.state === "zombie";
}

function factsOf(
  state: MemoryState,
): Pick<ProcessFacts, "fact" | "identity" | "inGroup" | "isExitedUnreaped"> {
  return {
    fact: (pid: number): Read<ProcessFact> => factIn(state, pid),
    identity: (pid: number): Read<ProcessIdentity> => factIn(state, pid),
    isExitedUnreaped: (pid: number): boolean => isExitedIn(state, pid),
    inGroup: (pgid: number): Read<readonly number[]> => {
      if ([...state.processes.keys()].some((pid) => state.obscured.has(pid))) {
        return UNANSWERED;
      }
      return {
        kind: "known",
        value: [...state.processes.values()]
          .filter((running) => running.group === pgid && running.state === "live")
          .map((running) => running.life.pid)
          .sort((left, right) => left - right),
      };
    },
  };
}

function kernelOf(state: MemoryState): SignalKernel {
  return {
    kill: (target: number, signal: string | 0): KillAnswer => kill(state, { target, signal }),
    facts: factsOf(state),
  };
}

/** Changes what the host has of the process with `pid`, when one has it. */
function changeProcess(
  state: MemoryState,
  pid: number,
  change: Partial<Pick<MemoryProcess, "state" | "isForeign">>,
): void {
  const running = state.processes.get(pid);
  if (running !== undefined) {
    state.processes.set(pid, { ...running, ...change });
  }
}

/** A memory host whose processes a test starts, ends, leaves unreaped and hides from reads. */
export function createProcessSignalsMemory(): ProcessSignalsMemory {
  const state: MemoryState = { processes: new Map(), obscured: new Set(), sent: [], started: 0 };
  return {
    ...processSignalsOver(kernelOf(state)),
    identity: (pid: number): Read<ProcessIdentity> => factIn(state, pid),
    sent: state.sent,
    run: (
      pid: number,
      options: { readonly group?: number; readonly isForeign?: boolean } = {},
    ): ExactProcess => {
      state.started += 1;
      const life = { pid, start: startOf(state.started) };
      const group = options.group ?? pid;
      state.processes.set(pid, { life, group, state: "live", isForeign: options.isForeign === true });
      return life;
    },
    end: (pid: number): void => {
      state.processes.delete(pid);
    },
    exit: (pid: number): void => changeProcess(state, pid, { state: "zombie" }),
    hide: (pid: number): void => changeProcess(state, pid, { state: "hidden" }),
    disown: (pid: number): void => changeProcess(state, pid, { isForeign: true }),
    obscure: (pid: number): void => {
      state.obscured.add(pid);
    },
    reveal: (pid: number): void => {
      state.obscured.delete(pid);
    },
  };
}

export type { ProcessSignalsMemory };
