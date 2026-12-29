import { expect as bunExpect } from "bun:test";
import { type Registrars, testsFor } from "./_platform-tests.ts";

/*
 * bun:test's `describe` and `test` for a test of a macOS fact or adapter (libSystem's calls, the kernel alarm, the
 * lock-file lease, launchd): as bun:test's own on macOS, and registering nothing on any other platform, never a skip.
 * A file takes them from here in place of bun:test's, as a Linux one takes `_linux-tests.ts`.
 */

const onDarwin = testsFor("darwin");

export const describe: Registrars["describe"] = onDarwin.describe;
export const test: Registrars["test"] = onDarwin.test;
// What a test file takes from bun:test beside them, so one import gives it all it declares and checks with.
export const expect: typeof bunExpect = bunExpect;
