import type { HostPlatform } from "./host-platform.ts";

/*
 * The errors each platform's exec can end with, by number, so a program that did not start is said to have failed
 * with the system's name for why. The first ones are POSIX's and the same everywhere; past them Linux and macOS number
 * differently. seatd-pipe --exec's tests start programs that fail with the ones that change what it does (ENOENT,
 * EACCES and ENOEXEC) on each platform CI runs.
 */

/** An error's name with the number a platform gives it. */
interface ExecError {
  readonly name: string;
  readonly number: number;
}

/** What Linux's `execve(2)` documents, as x86-64 and arm64 number it. */
const LINUX: readonly ExecError[] = [
  { name: "EPERM", number: 1 },
  { name: "ENOENT", number: 2 },
  { name: "EIO", number: 5 },
  { name: "E2BIG", number: 7 },
  { name: "ENOEXEC", number: 8 },
  { name: "ENOMEM", number: 12 },
  { name: "EACCES", number: 13 },
  { name: "EFAULT", number: 14 },
  { name: "ENOTDIR", number: 20 },
  { name: "EISDIR", number: 21 },
  { name: "EINVAL", number: 22 },
  { name: "ENFILE", number: 23 },
  { name: "EMFILE", number: 24 },
  { name: "ETXTBSY", number: 26 },
  { name: "ENAMETOOLONG", number: 36 },
  { name: "ENOSYS", number: 38 },
  { name: "ELOOP", number: 40 },
  { name: "ELIBBAD", number: 80 },
];

/** What macOS's `posix_spawn(2)` and `execve(2)` document. */
const DARWIN: readonly ExecError[] = [
  { name: "EPERM", number: 1 },
  { name: "ENOENT", number: 2 },
  { name: "EIO", number: 5 },
  { name: "E2BIG", number: 7 },
  { name: "ENOEXEC", number: 8 },
  { name: "ENOMEM", number: 12 },
  { name: "EACCES", number: 13 },
  { name: "EFAULT", number: 14 },
  { name: "ENOTDIR", number: 20 },
  { name: "EISDIR", number: 21 },
  { name: "EINVAL", number: 22 },
  { name: "ENFILE", number: 23 },
  { name: "EMFILE", number: 24 },
  { name: "ETXTBSY", number: 26 },
  { name: "ELOOP", number: 62 },
  { name: "ENAMETOOLONG", number: 63 },
  { name: "ENOSYS", number: 78 },
  { name: "EBADEXEC", number: 85 },
  { name: "EBADARCH", number: 86 },
  { name: "EBADMACHO", number: 88 },
];

const TABLES: Readonly<Record<HostPlatform, ReadonlyMap<number, string>>> = {
  linux: new Map(LINUX.map((error) => [error.number, error.name])),
  darwin: new Map(DARWIN.map((error) => [error.number, error.name])),
};

/** `ENOENT` for the platform's number for it, or `errno <n>` for one exec is not documented to give. */
export function execErrorNameOf(platform: HostPlatform, code: number): string {
  return TABLES[platform].get(code) ?? `errno ${code}`;
}
