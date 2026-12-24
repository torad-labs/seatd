import { expect, test } from "bun:test";
import { identityIn, KINFO_PROC_BYTES } from "./kinfo-proc.ts";
import { factOf, TASKALLINFO_BYTES, taskAllInfoOf } from "./proc-info.ts";
import { taskIn } from "./task-read.ts";

/*
 * What macOS's two structures say of one process at each moment of its own exit, over bytes this test writes at the
 * offsets the SDK's headers give. On a Mac, around hundreds of exits read both ways in turn, the kernel marked each
 * exit begun before it took the process's task away: libproc then failed with ESRCH while `kinfo_proc` still gave the
 * process as running, until it was a zombie. Each moment is read the same by both, so that no read calls live a
 * process another read has found ended, and a stop racing a command's own end is never left unable to say which.
 */

const PID = 4242;
const START_SECONDS = 1_763_740_800;
const START_MICROS = 7;
const APPLE_SILICON = { numer: 125, denom: 3 };
/** `p_stat` and `pbi_status` (sys/proc.h). */
const RUNNING = 2;
const STOPPED = 4;
const ZOMBIE = 5;
/** The bit each structure sets once the exit has begun: `P_WEXIT` in `p_flag`, `PROC_FLAG_INEXIT` in `pbi_flags`. */
const P_WEXIT = 0x20_00;
const PROC_FLAG_INEXIT = 4;
/**
 * Flags a 64-bit process that leads its group has at every stage, the bits beside the exit's own among them:
 * `P_LP64` and `P_EXEC` in `p_flag`, `PROC_FLAG_LP64`, `PROC_FLAG_SLEADER` and `PROC_FLAG_CTTY` in `pbi_flags`.
 */
const KINFO_OTHER_FLAGS = 0x40_04;
const BSD_OTHER_FLAGS = 0x70;

/** Where the fields read are: `kinfo_proc` from sys/sysctl.h, `proc_taskallinfo` from sys/proc_info.h. */
const KINFO_AT = { startSeconds: 0, startMicros: 8, flags: 32, status: 36, pid: 40 } as const;
const TASK_AT = { flags: 0, status: 4, pid: 12, group: 100, startSeconds: 120, startMicros: 128 } as const;

/** One moment of a process's life, as the kernel keeps it: its status, and whether its exit has begun. */
interface Moment {
  readonly status: number;
  readonly isExitBegun: boolean;
}

function kinfoAt(moment: Moment): Uint8Array {
  const bytes = new Uint8Array(KINFO_PROC_BYTES);
  const view = new DataView(bytes.buffer);
  view.setBigInt64(KINFO_AT.startSeconds, BigInt(START_SECONDS), true);
  view.setInt32(KINFO_AT.startMicros, START_MICROS, true);
  view.setUint32(KINFO_AT.flags, KINFO_OTHER_FLAGS + Number(moment.isExitBegun) * P_WEXIT, true);
  view.setUint8(KINFO_AT.status, moment.status);
  view.setInt32(KINFO_AT.pid, PID, true);
  return bytes;
}

function taskAt(moment: Moment): Uint8Array {
  const bytes = new Uint8Array(TASKALLINFO_BYTES);
  const view = new DataView(bytes.buffer);
  view.setUint32(TASK_AT.flags, BSD_OTHER_FLAGS + Number(moment.isExitBegun) * PROC_FLAG_INEXIT, true);
  view.setUint32(TASK_AT.status, moment.status, true);
  view.setInt32(TASK_AT.pid, PID, true);
  view.setInt32(TASK_AT.group, PID, true);
  view.setBigUint64(TASK_AT.startSeconds, BigInt(START_SECONDS), true);
  view.setBigUint64(TASK_AT.startMicros, BigInt(START_MICROS), true);
  return bytes;
}

const MOMENTS: readonly (Moment & { readonly label: string; readonly kind: "known" | "absent" })[] = [
  { label: "a running process is live", status: RUNNING, isExitBegun: false, kind: "known" },
  { label: "a stopped process is live", status: STOPPED, isExitBegun: false, kind: "known" },
  { label: "a process whose exit has begun is absent", status: RUNNING, isExitBegun: true, kind: "absent" },
  {
    label: "a stopped process whose exit has begun is absent",
    status: STOPPED,
    isExitBegun: true,
    kind: "absent",
  },
  { label: "a zombie is absent", status: ZOMBIE, isExitBegun: true, kind: "absent" },
];

test("kinfo_proc, the task every libproc read asks for and its fact agree at each moment of an exit", () => {
  for (const moment of MOMENTS) {
    const identity = identityIn(PID, { bytes: kinfoAt(moment), length: KINFO_PROC_BYTES });
    const task = taskIn({ bytes: taskAt(moment), length: TASKALLINFO_BYTES });
    const fact = factOf(taskAllInfoOf(taskAt(moment)), APPLE_SILICON);
    expect({ identity: identity.kind, task: task.kind, fact: fact.kind }, moment.label).toEqual({
      identity: moment.kind,
      task: moment.kind,
      fact: moment.kind,
    });
  }
});
