import { type ProcessStart, parseProcessStart } from "../process-start.ts";

/*
 * The kernel's values for one process as the ProcessFacts contract names them, shared by the two structures macOS
 * describes a process in: libproc's `proc_taskallinfo` (proc-info.ts) and sysctl's `kinfo_proc` (kinfo-proc.ts).
 * Both copy the same fields of the kernel's `struct proc`, so each value is turned into the contract's form once,
 * here. Nothing here does I/O.
 */

/** `SZOMB` (sys/proc.h), in `pbi_status` and `p_stat` alike: a zombie, which the contract calls absent. */
const STATUS_ZOMBIE = 5;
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

export { STATUS_ZOMBIE, startFrom, terminalDeviceOf };
