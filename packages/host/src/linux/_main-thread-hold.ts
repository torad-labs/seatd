import { dlopen, FFIType, type Library, read } from "bun:ffi";
import { codeOf } from "../thrown-error.ts";

/*
 * Holds one process's main thread, and no other, as a debugger holds it: the caller seizes that thread with ptrace
 * and interrupts it, and the process's other threads go on running. Where Yama's ptrace_scope is 1, as on this host,
 * only an ancestor may, so the caller is the test that started the process. A test of the watchdog holds the
 * daemon's main thread this way to see that the beat runs there (docs/agent-integration.md, section 10.1): freezing the whole
 * process, as SIGSTOP does, would stop a beat sent from any thread.
 */

const PTRACE_DETACH = 17;
const PTRACE_SEIZE = 16_902;
const PTRACE_INTERRUPT = 16_903;
const ERRNO_LOCATION = "__errno_location";
/** The scheduler states of a thread in a ptrace stop and of one stopped by a signal, as /proc writes them. */
const STOPPED_STATES = new Set(["t", "T"]);
const TRACED_STATE = "t";
const STOP_WAIT_MS = 5000;
const POLL_MS = 5;
const HALF = 2;

const LIBC_SYMBOLS = {
  ptrace: { args: [FFIType.i32, FFIType.i32, FFIType.ptr, FFIType.ptr], returns: FFIType.i64 },
  [ERRNO_LOCATION]: { args: [], returns: FFIType.ptr },
} as const;

/** Opened at the first hold, never at load, so a file that imports this loads on a host with no libc.so.6. */
let libc: Library<typeof LIBC_SYMBOLS> | undefined;

/** One hold: when the main thread was seen stopped and when it was let go, by the epoch millisecond. */
interface MainThreadHold {
  readonly heldAt: number;
  readonly releasedAt: number;
  /** How many other threads the process had midway through the hold, and how many of them were stopped. */
  readonly otherThreads: number;
  readonly otherThreadsStopped: number;
}

/** Runs one ptrace request on the thread `tid`, and answers 0, or the errno it failed with. */
function ptrace(request: number, tid: number): number {
  libc ??= dlopen("libc.so.6", LIBC_SYMBOLS);
  if (Number(libc.symbols.ptrace(request, tid, null, null)) === 0) {
    return 0;
  }
  const errno = libc.symbols[ERRNO_LOCATION]();
  if (errno === null) {
    return -1;
  }
  return read.i32(errno);
}

/** The scheduler state of the thread `tid` of `pid`, such as R, S or t, or undefined once it is gone. */
async function threadState(pid: number, tid: number): Promise<string | undefined> {
  let stat: string;
  try {
    stat = await Bun.file(`/proc/${pid}/task/${tid}/stat`).text();
  } catch (error) {
    const code = codeOf(error);
    if (code === "ENOENT" || code === "ESRCH") {
      return undefined;
    }
    throw error;
  }
  // The state follows the command's name, which is in parentheses and may hold any character.
  const nameEnd = ") ";
  return stat.slice(stat.lastIndexOf(nameEnd) + nameEnd.length).split(" ")[0];
}

async function otherThreadsOf(pid: number): Promise<number[]> {
  const tids: number[] = [];
  for await (const name of new Bun.Glob("*").scan({ cwd: `/proc/${pid}/task`, onlyFiles: false })) {
    if (Number(name) !== pid) {
      tids.push(Number(name));
    }
  }
  return tids;
}

async function untilTraceStopped(pid: number): Promise<void> {
  const deadline = Date.now() + STOP_WAIT_MS;
  while ((await threadState(pid, pid)) !== TRACED_STATE) {
    if (Date.now() >= deadline) {
      throw new Error(`the main thread of ${pid} did not stop when interrupted`);
    }
    await Bun.sleep(POLL_MS);
  }
}

/** Lets the thread go; a detach refused while the thread is still on its way into its stop is tried again. */
async function release(pid: number): Promise<void> {
  const deadline = Date.now() + STOP_WAIT_MS;
  while (
    ptrace(PTRACE_DETACH, pid) !== 0 &&
    Date.now() < deadline &&
    (await threadState(pid, pid)) !== undefined
  ) {
    await Bun.sleep(POLL_MS);
  }
}

/** Holds the main thread of `pid`, the thread whose id is `pid`, for `holdMs`, and no other thread of it. */
async function holdMainThread(pid: number, holdMs: number): Promise<MainThreadHold> {
  const seized = ptrace(PTRACE_SEIZE, pid);
  if (seized !== 0) {
    throw new Error(`ptrace could not seize the main thread of ${pid}: errno ${seized}`);
  }
  try {
    const interrupted = ptrace(PTRACE_INTERRUPT, pid);
    if (interrupted !== 0) {
      throw new Error(`ptrace could not interrupt the main thread of ${pid}: errno ${interrupted}`);
    }
    await untilTraceStopped(pid);
    const heldAt = Date.now();
    await Bun.sleep(holdMs / HALF);
    const others = await otherThreadsOf(pid);
    const states = await Promise.all(others.map((tid) => threadState(pid, tid)));
    const otherThreadsStopped = states.filter(
      (state) => state !== undefined && STOPPED_STATES.has(state),
    ).length;
    await Bun.sleep(Math.max(0, heldAt + holdMs - Date.now()));
    return { heldAt, releasedAt: Date.now(), otherThreads: others.length, otherThreadsStopped };
  } finally {
    await release(pid);
  }
}

export type { MainThreadHold };
export { holdMainThread };
