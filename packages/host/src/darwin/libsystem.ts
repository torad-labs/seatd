import { dlopen, FFIType, type Pointer, ptr, read, toArrayBuffer } from "bun:ffi";
import { err, ok, type Result } from "../result.ts";

/*
 * macOS's libSystem, the table the darwin adapters in @seatd/host call through: the kernel alarm, sysctl by name,
 * and errno. Only the broker channel keeps its socket calls in a table of its own (broker-channel.adapter.ts).
 * libproc's functions live in libSystem too, so they join this table rather than another one. Every symbol has a
 * fixed argument list: Bun's FFI cannot call a variadic C function portably on arm64, where variadic arguments go on
 * the stack. `fcntl` is variadic, and is called only with F_FULLFSYNC, which takes no third argument: with no
 * variadic argument passed, its two fixed ones are in registers as the table declares them. The library is opened at
 * the first call that needs it, never at load, so a Linux process that imports a darwin adapter never names a .dylib.
 * The raw symbols stay in this file; each is reached through a function below that takes and answers plain values.
 */

/** Where libSystem is; on macOS 11 and later it is served from the dyld shared cache under this name. */
const LIBSYSTEM_PATH = "/usr/lib/libSystem.B.dylib";
/** errno is a C int. */
const ERRNO_BYTES = 4;
/** libproc's and the Mach clock's C names, which are not camelCase. */
const PROC_PIDINFO = "proc_pidinfo";
const PROC_PIDFDINFO = "proc_pidfdinfo";
const PROC_LISTPIDS = "proc_listpids";
const MACH_TIMEBASE_INFO = "mach_timebase_info";
const PROC_PID_RUSAGE = "proc_pid_rusage";
const TOKEN_WORDS = 8;
const LOCAL_PEERTOKEN = 6;
/** `<sys/fcntl.h>`: flush the drive's cache to its media, which fsync(2) on macOS does not ask for. */
const F_FULLFSYNC = 51;

const LIBSYSTEM_SYMBOLS = {
  getsockopt: {
    args: [FFIType.i32, FFIType.i32, FFIType.i32, FFIType.ptr, FFIType.ptr],
    returns: FFIType.i32,
  },
  /** `unsigned alarm(unsigned seconds)`: one pending alarm per process; 0 cancels it. */
  alarm: { args: [FFIType.u32], returns: FFIType.u32 },
  /** `int sysctlbyname(const char *name, void *old, size_t *oldlen, void *new, size_t newlen)`. */
  sysctlbyname: {
    args: [FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.u64],
    returns: FFIType.i32,
  },
  /** `int *__error(void)`: where this thread's errno is. */
  __error: { args: [], returns: FFIType.ptr },
  /** `int proc_pidinfo(int pid, int flavor, uint64_t arg, void *buffer, int buffersize)`: bytes written, 0 on failure. */
  [PROC_PIDINFO]: {
    args: [FFIType.i32, FFIType.i32, FFIType.u64, FFIType.ptr, FFIType.i32],
    returns: FFIType.i32,
  },
  /** `int proc_pidfdinfo(int pid, int fd, int flavor, void *buffer, int buffersize)`: bytes written, 0 on failure. */
  [PROC_PIDFDINFO]: {
    args: [FFIType.i32, FFIType.i32, FFIType.i32, FFIType.ptr, FFIType.i32],
    returns: FFIType.i32,
  },
  /** `int proc_listpids(uint32_t type, uint32_t typeinfo, void *buffer, int buffersize)`: bytes written. */
  [PROC_LISTPIDS]: { args: [FFIType.u32, FFIType.u32, FFIType.ptr, FFIType.i32], returns: FFIType.i32 },
  /** `int sysctl(int *name, u_int namelen, void *old, size_t *oldlen, void *new, size_t newlen)`. */
  sysctl: {
    args: [FFIType.ptr, FFIType.u32, FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.u64],
    returns: FFIType.i32,
  },
  /** `kern_return_t mach_timebase_info(mach_timebase_info_t info)`: the Mach clock's ratio to nanoseconds. */
  [MACH_TIMEBASE_INFO]: { args: [FFIType.ptr], returns: FFIType.i32 },
  /** `int proc_pid_rusage(int pid, int flavor, rusage_info_t *buffer)`: 0, or -1 with errno set. */
  [PROC_PID_RUSAGE]: { args: [FFIType.i32, FFIType.i32, FFIType.ptr], returns: FFIType.i32 },
  /** `int fcntl(int fd, int cmd, ...)`, called only as `fcntl(fd, F_FULLFSYNC)`: 0, or -1 with errno set. */
  fcntl: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 },
  /** `int kqueue(void)`: a new event queue's descriptor, or -1 with errno set. */
  kqueue: { args: [], returns: FFIType.i32 },
  /** `int kevent(int kq, const struct kevent *changes, int n, struct kevent *events, int m, const struct timespec *)`. */
  kevent: {
    args: [FFIType.i32, FFIType.ptr, FFIType.i32, FFIType.ptr, FFIType.i32, FFIType.ptr],
    returns: FFIType.i32,
  },
} as const;

/** The table, opened on the first call in this process. */
function symbols(): ReturnType<typeof dlopen<typeof LIBSYSTEM_SYMBOLS>>["symbols"] {
  opened ??= dlopen(LIBSYSTEM_PATH, LIBSYSTEM_SYMBOLS);
  return opened.symbols;
}

let opened: ReturnType<typeof dlopen<typeof LIBSYSTEM_SYMBOLS>> | undefined;

/** This thread's errno, read right after the call that failed. */
function errno(): number {
  const location = symbols().__error();
  if (location === null) {
    return 0;
  }
  return read.i32(location);
}

/** Sets this thread's errno to 0, for a call whose 0 is both "nothing to write" and a failure. */
function clearErrno(): void {
  const location = symbols().__error();
  if (location !== null) {
    new Int32Array(toArrayBuffer(location, 0, ERRNO_BYTES))[0] = 0;
  }
}

/** A libproc call's answer: the bytes it wrote, or the errno it failed with, told apart by errno itself. */
function bytesOrErrno(written: number): Result<number, number> {
  const failure = errno();
  if (written <= 0 && failure !== 0) {
    return err(failure);
  }
  return ok(Math.max(written, 0));
}

/** One `proc_pidinfo` question: the pid, the flavor, and the flavor's argument (0 unless the flavor takes one). */
interface PidInfoRequest {
  readonly pid: number;
  readonly flavor: number;
  readonly arg?: number;
}

/** One `proc_pidfdinfo` question: the pid, its descriptor, and the flavor. */
interface PidFdInfoRequest {
  readonly pid: number;
  readonly descriptor: number;
  readonly flavor: number;
}

/** One `proc_listpids` question: which kind of list, and the value it filters on (a parent's pid, a device, a uid). */
interface ListPidsRequest {
  readonly type: number;
  readonly typeinfo: number;
}

/** The Mach clock's ratio to nanoseconds: a duration in its units times `numer`, over `denom`, is nanoseconds. */
interface Timebase {
  readonly numer: number;
  readonly denom: number;
}

/**
 * `alarm(2)`: asks the kernel for SIGALRM in `seconds`, replacing the pending one, or cancels it with 0. Answers the
 * seconds the replaced alarm had left, 0 when none was pending.
 */
export function alarm(seconds: number): number {
  return symbols().alarm(seconds);
}

/**
 * The bytes the kernel holds under the sysctl `name`, as `sysctlbyname(3)` gives them: the size is asked for first, so
 * a value of any length is read whole. A failure answers its errno (ENOENT for a name the kernel does not have).
 */
export function sysctlByName(name: string): Result<Uint8Array, number> {
  const named = new TextEncoder().encode(`${name}\0`);
  const size = new BigUint64Array(1);
  if (symbols().sysctlbyname(ptr(named), null, ptr(size), null, 0) !== 0) {
    return err(errno());
  }
  const value = new Uint8Array(Math.max(1, Number(size[0])));
  if (symbols().sysctlbyname(ptr(named), ptr(value), ptr(size), null, 0) !== 0) {
    return err(errno());
  }
  return ok(value.subarray(0, Number(size[0])));
}

/** `proc_pidinfo`: the bytes the kernel wrote into `into`, at most its length, or the errno (ESRCH: no such process). */
export function procPidInfo(request: PidInfoRequest, into: Uint8Array): Result<number, number> {
  clearErrno();
  return bytesOrErrno(
    symbols()[PROC_PIDINFO](request.pid, request.flavor, request.arg ?? 0, ptr(into), into.byteLength),
  );
}

/** `proc_pidfdinfo`: the bytes written into `into`, or the errno (EBADF: the descriptor is not open). */
export function procPidFdInfo(request: PidFdInfoRequest, into: Uint8Array): Result<number, number> {
  clearErrno();
  return bytesOrErrno(
    symbols()[PROC_PIDFDINFO](request.pid, request.descriptor, request.flavor, ptr(into), into.byteLength),
  );
}

/** `proc_listpids`: the bytes of pids written into `into`, at most its length, or the errno. */
export function procListPids(request: ListPidsRequest, into: Uint8Array): Result<number, number> {
  clearErrno();
  return bytesOrErrno(symbols()[PROC_LISTPIDS](request.type, request.typeinfo, ptr(into), into.byteLength));
}

/**
 * `sysctl(3)` by MIB: the bytes the kernel wrote into `into`, or, with no buffer, the size it would write. A failure
 * answers its errno (EINVAL for a process that does not exist, or one whose arguments this user may not read).
 */
export function sysctlMib(mib: readonly number[], into?: Uint8Array): Result<number, number> {
  const name = new Int32Array(mib);
  const size = new BigUint64Array([BigInt(into?.byteLength ?? 0)]);
  let buffer: Pointer | null = null;
  if (into !== undefined) {
    buffer = ptr(into);
  }
  if (symbols().sysctl(ptr(name), name.length, buffer, ptr(size), null, 0) !== 0) {
    return err(errno());
  }
  return ok(Number(size[0]));
}

/**
 * `proc_pid_rusage`: fills `into` with the `rusage_info` of `flavor`, which must be at least that structure's size, or
 * answers the errno (ESRCH: no such process).
 */
export function procPidRusage(
  request: { readonly pid: number; readonly flavor: number },
  into: Uint8Array,
): Result<void, number> {
  if (symbols()[PROC_PID_RUSAGE](request.pid, request.flavor, ptr(into)) !== 0) {
    return err(errno());
  }
  return ok();
}

/** `mach_timebase_info`: the Mach clock's ratio to nanoseconds, which libproc's CPU times are counted in. */
export function machTimebase(): Timebase {
  const ratio = new Uint32Array(2);
  symbols()[MACH_TIMEBASE_INFO](ptr(ratio));
  return { numer: ratio[0] ?? 0, denom: ratio[1] ?? 0 };
}

export type { ListPidsRequest, Timebase };
export { LIBSYSTEM_PATH };

/**
 * `fcntl(descriptor, F_FULLFSYNC)`: asks the drive to write what it holds of the file, and everything before it, to its
 * media, which a plain fsync on macOS leaves in the drive's cache. A filesystem that does not support it answers its
 * errno (ENOTSUP, EINVAL).
 */
export function fullFsync(descriptor: number): Result<void, number> {
  if (symbols().fcntl(descriptor, F_FULLFSYNC) !== 0) {
    return err(errno());
  }
  return ok();
}

/** `kqueue(2)`: a new event queue, or the errno. */
export function kqueue(): Result<number, number> {
  const descriptor = symbols().kqueue();
  if (descriptor < 0) {
    return err(errno());
  }
  return ok(descriptor);
}

/** `kevent(2)` with one change to make and nothing to read, or the errno (ESRCH: no such process). */
export function keventAdd(queue: number, change: Uint8Array): Result<void, number> {
  if (symbols().kevent(queue, ptr(change), 1, null, 0, null) < 0) {
    return err(errno());
  }
  return ok();
}

/** `kevent(2)` that never waits: how many events it wrote into `events`, or the errno. */
export function keventRead(
  queue: number,
  events: { readonly into: Uint8Array; readonly room: number },
): Result<number, number> {
  const atOnce = new BigInt64Array(2);
  const count = symbols().kevent(queue, null, 0, ptr(events.into), events.room, ptr(atOnce));
  if (count < 0) {
    return err(errno());
  }
  return ok(count);
}

/** A live numeric PID can belong to another task by the time proc_pidinfo answers. */
export function peerVersionStatus(token: Uint32Array, unique: Uint8Array): "exited" | "numeric" | "live" {
  // proc_uniqidentifierinfo: 16-byte UUID, two uint64 identifiers, then p_idversion.
  const versionOffset = 32;
  if (token.length !== TOKEN_WORDS || unique.byteLength < versionOffset + Uint32Array.BYTES_PER_ELEMENT) {
    return "numeric";
  }
  if (new DataView(unique.buffer, unique.byteOffset).getUint32(versionOffset, true) !== token[7]) {
    return "exited";
  }
  return "live";
}

/** SOL_LOCAL, LOCAL_PEERTOKEN: the connecting task's audit_token_t. */
export function peerToken(fd: number): Uint32Array | undefined {
  const token = new Uint32Array(TOKEN_WORDS);
  const length = new Uint32Array([token.byteLength]);
  if (
    symbols().getsockopt(fd, 0, LOCAL_PEERTOKEN, ptr(token), ptr(length)) !== 0 ||
    length[0] !== token.byteLength
  ) {
    return undefined;
  }
  return token;
}
