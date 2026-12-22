import type { ProcessFact, ProcessUse, Read, RunState } from "../process-facts.port.ts";
import type { ProcessStart } from "../process-start.ts";
import type { Timebase } from "./libsystem.ts";
import { isEnded, startFrom, terminalDeviceOf } from "./proc-values.ts";

/*
 * The layout of libproc's structures on macOS, in one file (.dev/plans/macos-support, milestone 09): the flavors seatd
 * asks for, each offset seatd reads, and how a structure's bytes become a ProcessFact. Apple's sys/proc_info.h calls
 * these interfaces subject to change, so every offset here was read from the SDK's header with offsetof on an
 * Apple Silicon Mac (macOS 15.6, arm64, Xcode 26.4.1's SDK), and `layoutRefusal` checks them against the reading process's
 * own facts before an adapter answers anything. Nothing here does I/O.
 */

/** `proc_pidinfo` flavors and `proc_listpids` types (sys/proc_info.h). */
const PROC_PIDLISTFDS = 1;
const PROC_PIDTASKALLINFO = 2;
const PROC_PIDLISTTHREADS = 6;
const PROC_PIDFDVNODEPATHINFO = 2;
const PROX_FDTYPE_VNODE = 1;
const PROC_PGRP_ONLY = 2;
const PROC_TTY_ONLY = 3;
const PROC_UID_ONLY = 4;
const PROC_PPID_ONLY = 6;

/** `struct proc_taskallinfo`: a `proc_bsdinfo` of 136 bytes, then a `proc_taskinfo` of 96. */
const TASKALLINFO_BYTES = 232;
const BSD_FLAGS = 0;
const BSD_STATUS = 4;
const BSD_PID = 12;
const BSD_PPID = 16;
const BSD_COMM = 48;
const COMM_BYTES = 16;
const BSD_NAME = 64;
const NAME_BYTES = 32;
const BSD_PGID = 100;
const BSD_TDEV = 108;
const BSD_TPGID = 112;
const BSD_START_SECONDS = 120;
const BSD_START_MICROS = 128;
/** `proc_taskinfo`'s fields, from its start at 136: `pti_total_user` at 16, `pti_total_system` 24, `pti_threadnum` 84, `pti_numrunning` 88. */
const TASK_USER_TIME = 152;
const TASK_SYSTEM_TIME = 160;
const TASK_THREADS = 220;
const TASK_RUNNING_THREADS = 224;

/**
 * `proc_pid_rusage`'s flavor and `struct rusage_info_v4` (sys/resource.h): `ri_user_time` at 16, `ri_system_time` at
 * 24, both in the Mach clock's units, and `ri_phys_footprint` at 72, the memory charged to the process, which Activity
 * Monitor shows.
 */
const RUSAGE_INFO_V4 = 4;
const RUSAGE_V4_BYTES = 296;
const RUSAGE_USER_TIME = 16;
const RUSAGE_SYSTEM_TIME = 24;
const RUSAGE_FOOTPRINT = 72;

/** `struct proc_fdinfo { int32_t proc_fd; uint32_t proc_fdtype; }`. */
const FDINFO_BYTES = 8;
const FDINFO_TYPE = 4;

/** `struct vnode_fdinfowithpath`: `pfi` (open flags first) at 0, `pvip` at 24, its `vinfo_stat` first, the path at 152. */
const VNODE_PATH_INFO_BYTES = 1200;
const VNODE_OPEN_FLAGS = 0;
/** `vst_dev` at 0 of the stat, `vst_mode` at 4, `vst_ino` at 8; the path at 152 of `pvip`. */
const VNODE_DEVICE = 24;
const VNODE_MODE = 28;
const VNODE_INODE = 32;
const VNODE_PATH = 176;
const PATH_BYTES = 1024;

/** `pbi_status` (sys/proc.h) of a stopped process. */
const STATUS_STOPPED = 4;
/** `PROC_FLAG_INEXIT` (sys/proc_info.h), which libproc sets in `pbi_flags` of a process whose exit has begun. */
const PROC_FLAG_INEXIT = 4;
/** `PROC_FLAG_SLEADER` (sys/proc_info.h), which libproc sets in `pbi_flags` of a session's leader, as a place value. */
const PROC_FLAG_SLEADER = 0x20;
/**
 * `fi_openflags`' write bit, FWRITE (2), as a place value; and `vst_mode`'s file type, the bits S_IFMT (0o170000)
 * holds, read as the mode's quotient by 0o10000, which is 0o10 for S_IFREG.
 */
const OPEN_FOR_WRITING = 2;
const BIT_VALUES = 2;
const FILE_TYPE_UNIT = 0o1_0000;
const FILE_TYPES = 0o20;
const REGULAR_FILE = 0o10;

/** The contract's CPU unit, 10 ms, in nanoseconds. */
const NANOS_PER_TICK: bigint = 10_000_000n;
const NANOS_PER_MICRO: bigint = 1000n;
/** What one `proc_taskallinfo` says, as seatd reads it. */
interface TaskAllInfo {
  readonly pid: number;
  readonly parent: number;
  readonly status: number;
  /** `pbi_flags`, read unsigned. */
  readonly flags: number;
  readonly group: number;
  /** `e_tdev` as the kernel gives it, NO_DEVICE when it has no terminal. */
  readonly device: number;
  readonly foregroundGroup: number;
  readonly startSeconds: bigint;
  readonly startMicros: bigint;
  readonly command: string;
  /** User and system time together, in the Mach clock's units. */
  readonly cpuTime: bigint;
  readonly runningThreads: number;
}

/** What the reading process knows of itself, which its own `proc_taskallinfo` must agree with. */
interface OwnProcess {
  readonly pid: number;
  readonly parent: number;
}

/** One open regular file, as one `vnode_fdinfowithpath` says it. */
interface VnodeFile {
  readonly isRegular: boolean;
  readonly isWritable: boolean;
  readonly device: bigint;
  readonly inode: bigint;
  readonly path: string;
}

function viewOf(bytes: Uint8Array): DataView {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

/** A NUL-terminated C string held in `length` bytes at `offset`. */
function cString(bytes: Uint8Array, place: { readonly offset: number; readonly length: number }): string {
  const field = bytes.subarray(place.offset, place.offset + place.length);
  const end = field.indexOf(0);
  if (end < 0) {
    return new TextDecoder().decode(field);
  }
  return new TextDecoder().decode(field.subarray(0, end));
}

/** `pbi_name` when it is not empty, else `pbi_comm`: what Apple's own proc_name gives. */
function commandOf(bytes: Uint8Array): string {
  const name = cString(bytes, { offset: BSD_NAME, length: NAME_BYTES });
  if (name !== "") {
    return name;
  }
  return cString(bytes, { offset: BSD_COMM, length: COMM_BYTES });
}

function taskAllInfoOf(bytes: Uint8Array): TaskAllInfo {
  const view = viewOf(bytes);
  return {
    pid: view.getInt32(BSD_PID, true),
    parent: view.getInt32(BSD_PPID, true),
    status: view.getUint32(BSD_STATUS, true),
    flags: view.getUint32(BSD_FLAGS, true),
    group: view.getInt32(BSD_PGID, true),
    device: view.getUint32(BSD_TDEV, true),
    foregroundGroup: view.getInt32(BSD_TPGID, true),
    startSeconds: view.getBigUint64(BSD_START_SECONDS, true),
    startMicros: view.getBigUint64(BSD_START_MICROS, true),
    command: commandOf(bytes),
    cpuTime: view.getBigUint64(TASK_USER_TIME, true) + view.getBigUint64(TASK_SYSTEM_TIME, true),
    runningThreads: view.getInt32(TASK_RUNNING_THREADS, true),
  };
}

/** Its terminal's device, 0 for none (NODEV), and that terminal's foreground group, 0 with no terminal. */
function terminalOf(task: TaskAllInfo): Pick<ProcessFact, "terminal" | "foregroundGroup"> {
  const terminal = terminalDeviceOf(task.device);
  if (terminal === 0) {
    return { terminal: 0, foregroundGroup: 0 };
  }
  return { terminal, foregroundGroup: Math.max(task.foregroundGroup, 0) };
}

/**
 * Stopped when the kernel says so, else running while any thread is running or runnable, else sleeping. Never
 * `blocked`: telling a disk wait from a sleep needs a read per thread of every sleeping process on every look.
 */
function runOf(task: TaskAllInfo): Exclude<RunState, "blocked"> {
  if (task.status === STATUS_STOPPED) {
    return "stopped";
  }
  if (task.runningThreads > 0) {
    return "running";
  }
  return "sleeping";
}

/** Whether the task's process has ended or is ending (`isEnded`), by `pbi_status` and `pbi_flags`. */
function isTaskEnded(task: TaskAllInfo): boolean {
  return isEnded({ status: task.status, flags: task.flags, exitBegun: PROC_FLAG_INEXIT });
}

/** Its start as seatd's ProcessStart, microseconds since 1970, from `pbi_start_tvsec` and `pbi_start_tvusec`. */
function startOf(task: TaskAllInfo): ProcessStart | undefined {
  return startFrom({ seconds: task.startSeconds, micros: task.startMicros });
}

/**
 * The fact a `proc_taskallinfo` says. The start is microseconds since 1970, `pbi_start_tvsec × 10^6 +
 * pbi_start_tvusec`: seatd's own identity for one life of a pid on macOS, 16 digits. The CPU time is in the Mach
 * clock's units (measured on Apple silicon: 125/3 ns each), turned into the contract's 10 ms.
 */
function factOf(task: TaskAllInfo, timebase: Timebase): Read<ProcessFact> {
  if (isTaskEnded(task)) {
    return { kind: "absent" };
  }
  const start = startOf(task);
  if (start === undefined || timebase.denom === 0) {
    return { kind: "unreadable", reason: "its start or the Mach clock's ratio is zero" };
  }
  const nanos: bigint = (task.cpuTime * BigInt(timebase.numer)) / BigInt(timebase.denom);
  const ticks: bigint = nanos / NANOS_PER_TICK;
  const terminal = terminalOf(task);
  return {
    kind: "known",
    value: {
      pid: task.pid,
      start,
      parent: task.parent,
      group: task.group,
      ...terminal,
      isSessionLeader: Math.floor(task.flags / PROC_FLAG_SLEADER) % BIT_VALUES === 1,
      run: runOf(task),
      cpuTicks: Number(ticks),
      command: task.command,
    },
  };
}

/**
 * The first field of the reading process's own `proc_taskallinfo` that disagrees with what it knows of itself, named,
 * or undefined when the layout holds. A structure that moved reads garbage, and this is what refuses it.
 */
function layoutRefusal(
  read: { readonly bytes: Uint8Array; readonly length: number },
  own: OwnProcess,
): string | undefined {
  if (read.length !== TASKALLINFO_BYTES) {
    return `proc_taskallinfo is ${read.length} bytes, not the ${TASKALLINFO_BYTES} its offsets assume`;
  }
  const task = taskAllInfoOf(read.bytes);
  if (task.pid !== own.pid) {
    return `proc_bsdinfo's pbi_pid reads ${task.pid}, not this process's ${own.pid}`;
  }
  if (task.parent !== own.parent) {
    return `proc_bsdinfo's pbi_ppid reads ${task.parent}, not this process's parent ${own.parent}`;
  }
  // The live canary compares this valid timestamp with its independent sysctl read.
  if (startOf(task) === undefined) {
    return "proc_bsdinfo's pbi_start_tvsec and pbi_start_tvusec do not read a valid start";
  }
  if (viewOf(read.bytes).getInt32(TASK_THREADS, true) < 1) {
    return "proc_taskinfo's pti_threadnum reads no thread in this process";
  }
  return undefined;
}

/** A duration in the Mach clock's units, in microseconds. */
function microsOf(units: bigint, timebase: Timebase): number {
  const nanos: bigint = (units * BigInt(timebase.numer)) / BigInt(timebase.denom);
  const micros: bigint = nanos / NANOS_PER_MICRO;
  return Number(micros);
}

/** What an `rusage_info_v4` says a process uses. */
function processUseOf(bytes: Uint8Array, timebase: Timebase): ProcessUse {
  const view = viewOf(bytes);
  return {
    memoryBytes: Number(view.getBigUint64(RUSAGE_FOOTPRINT, true)),
    cpuUserUsec: microsOf(view.getBigUint64(RUSAGE_USER_TIME, true), timebase),
    cpuSystemUsec: microsOf(view.getBigUint64(RUSAGE_SYSTEM_TIME, true), timebase),
  };
}

function vnodeFileOf(bytes: Uint8Array): VnodeFile {
  const view = viewOf(bytes);
  return {
    isRegular: Math.floor(view.getUint16(VNODE_MODE, true) / FILE_TYPE_UNIT) % FILE_TYPES === REGULAR_FILE,
    isWritable: Math.floor(view.getUint32(VNODE_OPEN_FLAGS, true) / OPEN_FOR_WRITING) % BIT_VALUES === 1,
    // dev_t is a signed 32-bit int, as stat(2) gives it.
    device: BigInt(view.getInt32(VNODE_DEVICE, true)),
    inode: view.getBigUint64(VNODE_INODE, true),
    path: cString(bytes, { offset: VNODE_PATH, length: PATH_BYTES }),
  };
}

/** The descriptor and type of the `index`th entry of a `PROC_PIDLISTFDS` answer. */
function descriptorAt(
  view: DataView,
  index: number,
): { readonly descriptor: number; readonly isVnode: boolean } {
  return {
    descriptor: view.getInt32(index * FDINFO_BYTES, true),
    isVnode: view.getUint32(index * FDINFO_BYTES + FDINFO_TYPE, true) === PROX_FDTYPE_VNODE,
  };
}

export type { OwnProcess, TaskAllInfo, VnodeFile };
export {
  descriptorAt,
  FDINFO_BYTES,
  factOf,
  isTaskEnded,
  layoutRefusal,
  PROC_PGRP_ONLY,
  PROC_PIDFDVNODEPATHINFO,
  PROC_PIDLISTFDS,
  PROC_PIDLISTTHREADS,
  PROC_PIDTASKALLINFO,
  PROC_PPID_ONLY,
  PROC_TTY_ONLY,
  PROC_UID_ONLY,
  processUseOf,
  RUSAGE_INFO_V4,
  RUSAGE_V4_BYTES,
  TASKALLINFO_BYTES,
  taskAllInfoOf,
  VNODE_PATH_INFO_BYTES,
  viewOf,
  vnodeFileOf,
};
