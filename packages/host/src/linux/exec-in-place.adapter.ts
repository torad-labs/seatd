import { dlopen, FFIType, type Library, ptr, read } from "bun:ffi";
import { readdirSync } from "node:fs";
import { execErrorNameOf } from "../exec-errors.ts";
import type { ExecInPlace, InPlaceProgram } from "../exec-in-place.port.ts";

/*
 * ExecInPlace on Linux, through execve(2) from glibc. execve keeps what a Bun process set up and a new program must not
 * inherit, so each is undone first, on the calling thread, which is the one execve replaces the process from: each
 * descriptor past 2 marked close-on-exec, each signal Bun ignores (SIGPIPE among them) back to its default, and the
 * thread's mask emptied. A signal Bun catches is left as it is: execve sets it to its default itself, and the runtime
 * still needs its own, as JavaScriptCore stops its threads with one to collect garbage. fcntl(2) is variadic, and
 * called with its third argument as a fixed one: on x86-64 and arm64 Linux a variadic int goes in the same register a
 * fixed one does. The library is opened at the call, never at load.
 */

const ERRNO_LOCATION = "__errno_location";
/** Linux numbers signals 1 to 64. */
const LAST_SIGNAL = 64;
/** glibc's `struct sigaction` on x86-64 and arm64, in 8-byte words: the handler first, then a 128-byte mask, the flags
 * and the restorer. */
const SIGACTION_WORDS = 19;
/** The handler that ignores a signal, `SIG_IGN`. */
const IGNORED = 1n;
const SIG_SETMASK = 2;
/** glibc's `sigset_t` is 128 bytes; all zero blocks nothing. */
const SIGSET_BYTES = 128;
const F_SETFD = 2;
const FD_CLOEXEC = 1;
const LAST_STANDARD_DESCRIPTOR = 2;
const OWN_DESCRIPTORS = "/proc/self/fd";

const SYMBOLS = {
  /** `int execve(const char *path, char *const argv[], char *const envp[])`: returns only on failure, with -1. */
  execve: { args: [FFIType.ptr, FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
  /** `sighandler_t signal(int signum, sighandler_t handler)`: a null handler is SIG_DFL. */
  signal: { args: [FFIType.i32, FFIType.ptr], returns: FFIType.ptr },
  /** `int sigaction(int signum, const struct sigaction *act, struct sigaction *oldact)`, here only to read one. */
  sigaction: { args: [FFIType.i32, FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
  sigprocmask: { args: [FFIType.i32, FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
  fcntl: { args: [FFIType.i32, FFIType.i32, FFIType.i32], returns: FFIType.i32 },
  [ERRNO_LOCATION]: { args: [], returns: FFIType.ptr },
} as const;

let opened: Library<typeof SYMBOLS> | undefined;

/** `text` as C reads a string: its UTF-8 bytes and a NUL. */
function cString(text: string): Uint8Array {
  return new TextEncoder().encode(`${text}\0`);
}

function tableOf(words: readonly string[], kept: Uint8Array[]): BigUint64Array {
  const table = new BigUint64Array(words.length + 1);
  for (const [index, word] of words.entries()) {
    const bytes = cString(word);
    kept.push(bytes);
    table[index] = BigInt(ptr(bytes));
  }
  return table;
}

/** This process's descriptors past the standard three, as `/proc` lists them. */
function ownDescriptors(): number[] {
  return readdirSync(OWN_DESCRIPTORS)
    .map(Number)
    .filter((descriptor) => Number.isInteger(descriptor) && descriptor > LAST_STANDARD_DESCRIPTOR);
}

function execInPlace(program: InPlaceProgram): string {
  opened ??= dlopen("libc.so.6", SYMBOLS);
  const call = opened.symbols;
  const kept: Uint8Array[] = [];
  const path = cString(program.path);
  const argv = tableOf(program.argv, kept);
  const env = tableOf(
    Object.entries(program.env).map(([name, value]) => `${name}=${value}`),
    kept,
  );
  // The listing's own descriptor is closed again before this loop runs.
  for (const descriptor of ownDescriptors()) {
    call.fcntl(descriptor, F_SETFD, FD_CLOEXEC);
  }
  const action = new BigUint64Array(SIGACTION_WORDS);
  for (let signal = 1; signal <= LAST_SIGNAL; signal += 1) {
    if (call.sigaction(signal, null, ptr(action)) === 0 && action[0] === IGNORED) {
      call.signal(signal, null);
    }
  }
  call.sigprocmask(SIG_SETMASK, ptr(new Uint8Array(SIGSET_BYTES)), null);
  call.execve(ptr(path), ptr(argv), ptr(env));
  const errno = call[ERRNO_LOCATION]();
  if (errno === null) {
    return "EINVAL";
  }
  return execErrorNameOf("linux", read.i32(errno));
}

export const linuxExecInPlace: ExecInPlace = execInPlace;
