import { expect as bunExpect, setDefaultTimeout as bunSetDefaultTimeout } from "bun:test";
import { type Registrars, testsFor } from "./_platform-tests.ts";

/*
 * bun:test's `describe`, `test` and hooks for a test of a macOS fact or adapter (libSystem's calls, the kernel alarm,
 * the lock-file lease, launchd): as bun:test's own on macOS, and registering nothing on any other platform, never a
 * skip. A file takes them from here in place of bun:test's, as a Linux one takes `_linux-tests.ts`
 * (.dev/plans/macos-support, milestones 08 and 12).
 */

const onDarwin = testsFor("darwin");

export const describe: Registrars["describe"] = onDarwin.describe;
export const test: Registrars["test"] = onDarwin.test;
export const beforeAll: Registrars["beforeAll"] = onDarwin.beforeAll;
export const afterAll: Registrars["afterAll"] = onDarwin.afterAll;
export const beforeEach: Registrars["beforeEach"] = onDarwin.beforeEach;
export const afterEach: Registrars["afterEach"] = onDarwin.afterEach;
// What a test file takes from bun:test beside them, so one import gives it all it declares and checks with.
export const expect: typeof bunExpect = bunExpect;
export const setDefaultTimeout: typeof bunSetDefaultTimeout = bunSetDefaultTimeout;
