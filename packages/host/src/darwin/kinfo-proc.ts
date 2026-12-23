import type { ProcessIdentity, Read } from "../process-facts.port.ts";
import type { ProcessStart } from "../process-start.ts";
import { viewOf } from "./proc-info.ts";
import { hasFlag, isEnded, STATUS_ZOMBIE, startFrom, terminalDeviceOf } from "./proc-values.ts";

/*
 * The layout of `struct kinfo_proc` (sys/sysctl.h), which `sysctl {CTL_KERN, KERN_PROC, KERN_PROC_PID, pid}` fills
 * for any process, another user's included, and which ps reads: libproc's `proc_pidinfo` refuses another user's
 * process with EPERM, so a walk up a process's parents reads its steps here (.dev/plans/macos-support, milestone 13).
 * Every offset was read from the SDK's header with offsetof on an Apple Silicon Mac (macOS 15.6, arm64, Xcode
 * 26.4.1's SDK), and `kinfoRefusal` checks them against the reading process's own facts before an adapter answers anything.
 * Nothing here does I/O.
 */

/** The MIB of one process's `kinfo_proc`, before its pid. */
const CTL_KERN = 1;
const KERN_PROC = 14;
const KERN_PROC_PID = 1;
/** `struct kinfo_proc`: an `extern_proc` of 296 bytes, then an `eproc`. */
const KINFO_PROC_BYTES = 648;
/** `kp_proc.p_un.__p_starttime`, a `timeval`: `tv_sec` (64 bits) at 0, `tv_usec` (32 bits) at 8. */
const START_SECONDS = 0;
const START_MICROS = 8;
/** `kp_proc.p_flag`, `kp_proc.p_stat`, one byte, and `kp_proc.p_pid`. */
const FLAGS = 32;
const STATUS = 36;
const PID = 40;
/** `kp_eproc.e_ppid` and `kp_eproc.e_tdev`, from the structure's start. */
const PARENT = 560;
const DEVICE = 572;
/** `P_WEXIT` (sys/proc.h), which the kernel sets in the `p_flag` it gives of a process whose exit has begun. */
const EXIT_BEGUN = 0x20_00;
/** `P_TRANSLATED` (sys/proc.h), set in the `p_flag` of an Intel process Rosetta 2 runs on Apple silicon. */
const TRANSLATED = 0x2_00_00;

/** What the reading process knows of itself, which its own `kinfo_proc` must agree with. */
interface OwnIdentity {
  readonly pid: number;
  readonly parent: number;
  /** Its start as its own `proc_taskallinfo` reads it, which `kinfo_proc` copies from the same `p_start`. */
  readonly start: ProcessStart;
}

/** The MIB that names `pid`'s `kinfo_proc`. */
function kinfoMib(pid: number): readonly number[] {
  return [CTL_KERN, KERN_PROC, KERN_PROC_PID, pid];
}

/**
 * The identity a `kinfo_proc` of `pid` says. The kernel answers a pid no process has with no bytes and no error, so
 * an empty answer is absent, as a zombie is, and as a process whose exit has begun is (`isEnded`).
 */
function identityIn(
  pid: number,
  read: { readonly bytes: Uint8Array; readonly length: number },
): Read<ProcessIdentity> {
  if (read.length === 0) {
    return { kind: "absent" };
  }
  if (read.length !== KINFO_PROC_BYTES) {
    return { kind: "unreadable", reason: `kinfo_proc is ${read.length} bytes, not ${KINFO_PROC_BYTES}` };
  }
  const view = viewOf(read.bytes);
  if (isEnded({ status: view.getUint8(STATUS), flags: view.getUint32(FLAGS, true), exitBegun: EXIT_BEGUN })) {
    return { kind: "absent" };
  }
  const start = startFrom({
    seconds: view.getBigInt64(START_SECONDS, true),
    micros: BigInt(view.getInt32(START_MICROS, true)),
  });
  if (start === undefined || view.getInt32(PID, true) !== pid) {
    return { kind: "unreadable", reason: "kinfo_proc names another pid, or no start" };
  }
  return {
    kind: "known",
    value: {
      pid,
      start,
      parent: view.getInt32(PARENT, true),
      terminal: terminalDeviceOf(view.getUint32(DEVICE, true)),
    },
  };
}

/**
 * Whether a `kinfo_proc` of `pid` shows the process exited and left unreaped (`SZOMB`): on macOS a process with a thread
 * still running is never one. A structure of another size, or naming another pid, proves nothing.
 */
function isExitedIn(pid: number, read: { readonly bytes: Uint8Array; readonly length: number }): boolean {
  if (read.length !== KINFO_PROC_BYTES) {
    return false;
  }
  const view = viewOf(read.bytes);
  return view.getUint8(STATUS) === STATUS_ZOMBIE && view.getInt32(PID, true) === pid;
}

/** Whether a `kinfo_proc` of `pid` shows Rosetta 2 runs it; a structure of another size or pid proves nothing. */
function isTranslatedIn(pid: number, read: { readonly bytes: Uint8Array; readonly length: number }): boolean {
  if (read.length !== KINFO_PROC_BYTES) {
    return false;
  }
  const view = viewOf(read.bytes);
  return view.getInt32(PID, true) === pid && hasFlag(view.getUint32(FLAGS, true), TRANSLATED);
}

/**
 * The first field of the reading process's own `kinfo_proc` that disagrees with what it knows of itself, named, or
 * undefined when the layout holds. A structure that moved reads garbage, and this is what refuses it.
 */
function kinfoRefusal(
  read: { readonly bytes: Uint8Array; readonly length: number },
  own: OwnIdentity,
): string | undefined {
  if (read.length !== KINFO_PROC_BYTES) {
    return `kinfo_proc is ${read.length} bytes, not the ${KINFO_PROC_BYTES} its offsets assume`;
  }
  const identity = identityIn(own.pid, read);
  if (identity.kind !== "known") {
    return "kinfo_proc's p_pid or p_starttime does not read as this process's";
  }
  if (identity.value.parent !== own.parent) {
    return `kinfo_proc's e_ppid reads ${identity.value.parent}, not this process's parent ${own.parent}`;
  }
  if (identity.value.start !== own.start) {
    return "kinfo_proc's p_starttime is not the start proc_taskallinfo reads for this process";
  }
  return undefined;
}

export type { OwnIdentity };
export { identityIn, isExitedIn, isTranslatedIn, KINFO_PROC_BYTES, kinfoMib, kinfoRefusal };
