import { dlopen, FFIType } from "bun:ffi";

/*
 * Whether two threads hold one descriptor table, asked of the kernel by kcmp(2) with KCMP_FILES. It asks for the same
 * right as reading those tables under /proc does. A kernel built without it, a thread that has ended, or an
 * architecture not named here answers no, and the table is then read, as if it were the thread's own.
 */

/** kcmp's number: asm/unistd_64.h, and the generic table that arm64 uses. */
const KCMP_CALL: Readonly<Partial<Record<NodeJS.Architecture, number>>> = { x64: 312, arm64: 272 };
const KCMP_FILES = 2;

const LIBC_SYMBOLS = {
  syscall: {
    args: [FFIType.i64, FFIType.i32, FFIType.i32, FFIType.i32, FFIType.u64, FFIType.u64],
    returns: FFIType.i64,
  },
} as const;

type Compare = (left: number, right: number) => boolean;

let compare: Compare | undefined;

function openCompare(): Compare {
  const call = KCMP_CALL[process.arch];
  if (call === undefined) {
    return () => false;
  }
  const libc = dlopen("libc.so.6", LIBC_SYMBOLS);
  return (left: number, right: number): boolean =>
    Number(libc.symbols.syscall(call, left, right, KCMP_FILES, 0, 0)) === 0;
}

function sharesTable(left: number, right: number): boolean {
  compare ??= openCompare();
  return compare(left, right);
}

export { sharesTable };
