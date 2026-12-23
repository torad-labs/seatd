import { type ProcessStart, parseProcessStart } from "../process-start.ts";

/*
 * The kernel's values for one process as the ProcessFacts contract names them, shared by the two structures macOS
 * describes a process in: libproc's `proc_taskallinfo` (proc-info.ts) and sysctl's `kinfo_proc` (kinfo-proc.ts).
 * Both copy the same fields of the kernel's `struct proc`, so each value is turned into the contract's form once,
 * here. Nothing here does I/O.
 */

/** `SZOMB` (sys/proc.h), in `pbi_status` and `p_stat` alike: a zombie. */
const STATUS_ZOMBIE = 5;
const BIT_VALUES = 2;
/** The controlling terminal's device of a process that has none: NODEV, -1, read unsigned. */
const NO_DEVICE = 0xff_ff_ff_ff;
const MICROS_PER_SECOND: bigint = BigInt(1_000_000);
/** The digits of a microsecond count below a second. */
const MICROS_DIGITS = 6;

/** A controlling terminal's device as the kernel gives it, unsigned, as the contract's: 0 for none (NODEV). */
function terminalDeviceOf(device: number): number {
  if (device === NO_DEVICE) {
    return 0;
  }
  return device;
}

/**
 * A start the kernel keeps as a `timeval` (`p_start`, which `pbi_start_tvsec` and `kinfo_proc`'s `p_starttime` both
 * copy) as seatd's ProcessStart: the decimal of `seconds × 10^6 + micros`, microseconds since 1970, which is the
 * seconds' digits followed by the microseconds' six. A microsecond count outside one second is no start this reader
 * trusts.
 */
function startFrom(time: { readonly seconds: bigint; readonly micros: bigint }): ProcessStart | undefined {
  if (time.micros < 0n || time.micros >= MICROS_PER_SECOND) {
    return undefined;
  }
  return parseProcessStart(time.seconds.toString() + time.micros.toString().padStart(MICROS_DIGITS, "0"));
}

/** Where one structure says a process stands in its life: its status, and its flags, read unsigned. */
interface LifeMarks {
  readonly status: number;
  readonly flags: number;
  /**
   * The one bit of `flags` the structure sets from the kernel's `P_LEXIT` once the exit has begun: `P_WEXIT` in
   * `kinfo_proc`'s `p_flag`, `PROC_FLAG_INEXIT` in `proc_bsdinfo`'s `pbi_flags`.
   */
  readonly exitBegun: number;
}

/**
 * Whether the process has ended or is ending, which the contract calls absent: a zombie, or one whose exit has begun.
 * The kernel marks an exit begun (`P_LEXIT`) before it takes the process's task away, and both structures copy that
 * mark. From the moment the task is gone libproc answers for the process with ESRCH, while `kinfo_proc` shows it
 * running until it is a zombie: read by status alone, one structure would call live a process the other has found
 * ended, a command in the last moment of its exit would be at once gone and still running, and a stop would answer
 * that it could not tell. Read by the mark as well, both say the same at every moment of an exit, and say it for good.
 */
function isEnded(marks: LifeMarks): boolean {
  return marks.status === STATUS_ZOMBIE || hasFlag(marks.flags, marks.exitBegun);
}

/** Whether `flags` holds the one bit `flag`. */
function hasFlag(flags: number, flag: number): boolean {
  return Math.floor(flags / flag) % BIT_VALUES === 1;
}

export { hasFlag, isEnded, STATUS_ZOMBIE, startFrom, terminalDeviceOf };
