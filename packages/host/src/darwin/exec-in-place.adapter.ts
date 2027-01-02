import { dlopen, FFIType, type Library, ptr } from "bun:ffi";
import { execErrorNameOf } from "../exec-errors.ts";
import type { ExecInPlace, InPlaceProgram } from "../exec-in-place.port.ts";

/*
 * ExecInPlace on macOS, through Apple's posix_spawn(2) with POSIX_SPAWN_SETEXEC, which replaces the calling process
 * as execve(2) does. The same call closes every descriptor not named (POSIX_SPAWN_CLOEXEC_DEFAULT), and 0, 1 and 2
 * are named; sets every signal to its default (POSIX_SPAWN_SETSIGDEF); and blocks none (POSIX_SPAWN_SETSIGMASK). None
 * of its calls is variadic, which Bun's FFI cannot make portably on arm64, as fcntl(2) would be. The library is opened
 * at the call, never at load.
 */

const LIBSYSTEM_PATH = "/usr/lib/libSystem.B.dylib";
const SPAWN = "posix_spawn";
const ATTR_INIT = "posix_spawnattr_init";
const ATTR_FLAGS = "posix_spawnattr_setflags";
const ATTR_DEFAULTS = "posix_spawnattr_setsigdefault";
const ATTR_MASK = "posix_spawnattr_setsigmask";
const ACTIONS_INIT = "posix_spawn_file_actions_init";
const ACTIONS_INHERIT = "posix_spawn_file_actions_addinherit_np";

/** `<spawn.h>`'s flags. Distinct bits, so their sum is their union. */
const SETSIGDEF = 0x00_04;
const SETSIGMASK = 0x00_08;
const SETEXEC = 0x00_40;
const CLOEXEC_DEFAULT = 0x40_00;
const FLAGS: number = SETEXEC + CLOEXEC_DEFAULT + SETSIGDEF + SETSIGMASK;
/** A `sigset_t` is 32 bits here: every signal, and none. */
const EVERY_SIGNAL = 0xff_ff_ff_ff;
/** The descriptors the program keeps: its terminal. */
const STANDARD_DESCRIPTORS = [0, 1, 2];

const SYMBOLS = {
  /** `int posix_spawn(pid_t *, const char *, const posix_spawn_file_actions_t *, const posix_spawnattr_t *, argv, envp)`. */
  [SPAWN]: {
    args: [FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr],
    returns: FFIType.i32,
  },
  [ATTR_INIT]: { args: [FFIType.ptr], returns: FFIType.i32 },
  /** `int posix_spawnattr_setflags(posix_spawnattr_t *, short)`. */
  [ATTR_FLAGS]: { args: [FFIType.ptr, FFIType.i16], returns: FFIType.i32 },
  [ATTR_DEFAULTS]: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
  [ATTR_MASK]: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
  [ACTIONS_INIT]: { args: [FFIType.ptr], returns: FFIType.i32 },
  [ACTIONS_INHERIT]: { args: [FFIType.ptr, FFIType.i32], returns: FFIType.i32 },
} as const;

let opened: Library<typeof SYMBOLS> | undefined;

/** `text` as C reads a string: its UTF-8 bytes and a NUL. */
function cString(text: string): Uint8Array {
  return new TextEncoder().encode(`${text}\0`);
}

/** NUL-terminated copies of `words`, and the NULL-ended table of their addresses; the copies must outlive the call. */
function tableOf(words: readonly string[], kept: Uint8Array[]): BigUint64Array {
  const table = new BigUint64Array(words.length + 1);
  for (const [index, word] of words.entries()) {
    const bytes = cString(word);
    kept.push(bytes);
    table[index] = BigInt(ptr(bytes));
  }
  return table;
}

/** The first of `codes` that is not 0, which is how each of these calls fails. */
function firstFailure(codes: readonly number[]): number {
  return codes.find((code) => code !== 0) ?? 0;
}

function execInPlace(program: InPlaceProgram): string {
  opened ??= dlopen(LIBSYSTEM_PATH, SYMBOLS);
  const call = opened.symbols;
  // Each is an opaque pointer that its init allocates.
  const attributes = new BigUint64Array(1);
  const actions = new BigUint64Array(1);
  const every = new Uint32Array([EVERY_SIGNAL]);
  const none = new Uint32Array([0]);
  const prepared = firstFailure([
    call[ATTR_INIT](ptr(attributes)),
    call[ACTIONS_INIT](ptr(actions)),
    call[ATTR_FLAGS](ptr(attributes), FLAGS),
    call[ATTR_DEFAULTS](ptr(attributes), ptr(every)),
    call[ATTR_MASK](ptr(attributes), ptr(none)),
    ...STANDARD_DESCRIPTORS.map((descriptor) => call[ACTIONS_INHERIT](ptr(actions), descriptor)),
  ]);
  if (prepared !== 0) {
    return execErrorNameOf("darwin", prepared);
  }
  const kept: Uint8Array[] = [];
  const path = cString(program.path);
  const argv = tableOf(program.argv, kept);
  const env = tableOf(
    Object.entries(program.env).map(([name, value]) => `${name}=${value}`),
    kept,
  );
  const failed = call[SPAWN](null, ptr(path), ptr(actions), ptr(attributes), ptr(argv), ptr(env));
  return execErrorNameOf("darwin", failed);
}

export const darwinExecInPlace: ExecInPlace = execInPlace;
