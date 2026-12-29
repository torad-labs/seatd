import type { ProcessStart, StartForm } from "./process-start.ts";

/*
 * What the operating system says about a process: the primitive reads, one contract for every platform, with the
 * algorithms that walk processes written once above it. Each platform's adapter is in its own folder; the contract's
 * suite is process-facts.contract.ts.
 */

/** A read never guesses. `absent`: no such live process. `unreadable`: it may exist, and the host did not answer. */
export type Read<Value> =
  | { readonly kind: "known"; readonly value: Value }
  | { readonly kind: "absent" }
  | { readonly kind: "unreadable"; readonly reason: string };

/** A read the host did not answer, and why. */
export function unreadable(reason: string): Read<never> {
  return { kind: "unreadable", reason };
}

/**
 * `blocked` is a wait no signal interrupts, usually disk. A dead or zombie process is `absent`, not a state, and so is
 * one whose exit the host shows has begun. Once one read has found a process ended, the others say the same of it: on
 * macOS its fact, identity and children, and `onTerminal`, `ofUser` and `inGroup`; on Linux its fact, identity and
 * `inGroup`. Linux's known gap: a thread-group leader that has exited while other threads run reads as ended.
 */
export type RunState = "running" | "sleeping" | "blocked" | "stopped";

/**
 * Which life of a pid a process is, and where it stands: what a walk up a process's parents needs. A host answers it
 * for any process it can name, another user's included, where it may refuse that process's fact (macOS does).
 */
export interface ProcessIdentity {
  readonly pid: number;
  readonly start: ProcessStart;
  /** Its parent's pid, 0 for the first process. */
  readonly parent: number;
  /** The device number of its controlling terminal, 0 when it has none. */
  readonly terminal: number;
}

export interface ProcessFact extends ProcessIdentity {
  /** Its process group. */
  readonly group: number;
  /** That terminal's foreground process group, 0 when it has no terminal. */
  readonly foregroundGroup: number;
  /** Whether it leads its session: the one process a terminal opened for a session belongs to, whatever its parent. */
  readonly isSessionLeader: boolean;
  readonly run: RunState;
  /** CPU time it has used, user and system together, in units of 10 ms on every platform. */
  readonly cpuTicks: number;
  /** Its short command name, as the kernel keeps it. */
  readonly command: string;
}

/** One regular file a process holds open. */
export interface OpenFile {
  readonly descriptor: number;
  readonly isWritable: boolean;
  readonly device: bigint;
  readonly inode: bigint;
  /** The path the host records for it, which may be stale after a rename; undefined for one longer than it can say. */
  readonly path: string | undefined;
}

/** A process's open regular files, read as one consistent table. */
export interface OpenFiles {
  readonly files: readonly OpenFile[];
  /** Every descriptor read to answer, regular file or not, in every table read: the work a caller's budget counts. */
  readonly descriptors: number;
}

/** CPU time one process has used, in microseconds, in user mode and in the kernel. */
export interface ProcessCpu {
  readonly cpuUserUsec: number;
  readonly cpuSystemUsec: number;
}

/** What one process uses now. */
export interface ProcessUse extends ProcessCpu {
  /** Memory charged to this process alone, in bytes: its proportional share on Linux, its footprint on macOS. */
  readonly memoryBytes: number;
}

export interface ProcessFacts {
  /** One read of the host for one process: synchronous, since a walk reads a process twice and compares. */
  fact(pid: number): Read<ProcessFact>;
  /**
   * Its identity and place, the same as its fact's wherever its fact is known. A host answers it for another user's
   * process too, whose fact it may refuse (macOS keeps that process's run state and CPU time from this user).
   */
  identity(pid: number): Read<ProcessIdentity>;
  /**
   * True only where the host shows `pid`'s row exited and left unreaped with every thread of it ended, the row a zombie
   * leaves: whatever life had the pid, the one before it is over too. False proves nothing: a live process, one with a
   * thread still running, none, or a row the host would not show. A host that cannot tell leaves this out.
   */
  isExitedUnreaped?(pid: number): boolean;
  /**
   * True only where the host shows `pid` is a program for another processor that it translates: an Intel program on
   * Apple silicon, under Rosetta 2. False proves nothing. A host that translates none leaves this out.
   */
  isTranslated?(pid: number): boolean;
  /** Its threads, each an opaque id, sorted: compared and counted, never read. A read of its own, as it costs more. */
  threads(pid: number): Read<readonly string[]>;
  /**
   * Its direct children, sorted. A thread that starts or ends meanwhile is no reason to refuse: where threads keep
   * children lists of their own (Linux), one that ended is left out and the read is repeated until the threads hold
   * still, bounded (linux/children-read.ts names the exceptions); past the bound it is `unreadable`, never a short
   * list.
   */
  children(pid: number): Read<readonly number[]>;
  /** True only when the host proves it is blocked reading its controlling terminal. False proves nothing. */
  hasTerminalInputWait(fact: ProcessFact): boolean;
  /**
   * Its open regular files: every descriptor held throughout the read by a thread alive throughout it. A thread that
   * starts or ends meanwhile is no reason to refuse: where threads keep tables of their own (Linux), one that started
   * is read too, until a listing is shown to name every thread alive (linux/open-files.ts names the one exception).
   * More than `limit` descriptors, a table that did not hold still while it was read, or tables this reader may not
   * read, is `unreadable`, never a partial list.
   */
  openFiles(pid: number, limit: number): Read<OpenFiles>;
  /**
   * The paths its descriptors name, read without touching the files they name where the host allows (Linux reads the
   * links alone; macOS's libproc reads each vnode), so a mount that no longer answers hangs no read on Linux. Sockets
   * and pipes name none. A descriptor opened or closed while it is read is no reason to refuse: every descriptor held
   * throughout is named. More than `limit` descriptors, or a path longer than the host can say, is `unreadable`.
   */
  openPaths(pid: number, limit: number): Read<readonly string[]>;
  /**
   * The named variables of its environment, `undefined` for a name it does not have, and never a name not asked
   * for. An environment longer than 65,536 bytes is `unreadable`: it is never read whole.
   */
  environment(pid: number, names: readonly string[]): Read<ReadonlyMap<string, string | undefined>>;
  /**
   * What it uses now. On Linux the kernel walks the process's whole page table to answer, a millisecond for a process of
   * ordinary size and tens for a large one, so a caller that reads often reads `cpu` and this rarely.
   */
  use(pid: number): Read<ProcessUse>;
  /** The CPU time `use` answers, without its memory: as cheap as its fact. */
  cpu(pid: number): Read<ProcessCpu>;
  /** Every live process whose controlling terminal is this device, sorted. Device 0 is no terminal and lists none. */
  onTerminal(device: number): Read<readonly number[]>;
  /** Every live process of the user this process runs as, sorted. */
  ofUser(): Read<readonly number[]>;
  /**
   * Every live process in group `pgid`, of any user, sorted: a process this user started under another effective
   * user, as under sudo, is one. A process whose group cannot be read makes the list unreadable, as it may be one.
   */
  inGroup(pgid: number): Read<readonly number[]>;
  /**
   * One of this host's starts as a program writes it in `form`, so a record another program wrote can be compared
   * with it: undefined for a form this host does not write its starts in. The `start` form is the start itself.
   */
  startAs(start: ProcessStart, form: StartForm): string | undefined;
}
