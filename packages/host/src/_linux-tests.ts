import { expect as bunExpect, setDefaultTimeout as bunSetDefaultTimeout } from "bun:test";
import { type Registrars, testsFor } from "./_platform-tests.ts";

/*
 * bun:test's `describe`, `test` and hooks for a test of a Linux fact or adapter (systemd scopes and caps, cgroup files,
 * /proc, sd_notify, the abstract-name lease, the syscall proof): as bun:test's own on Linux, and registering nothing
 * on any other platform, never a skip. A file takes them from here in place of bun:test's
 * (.dev/plans/macos-support, milestone 08, class B).
 */

const onLinux = testsFor("linux");

export const describe: Registrars["describe"] = onLinux.describe;
export const test: Registrars["test"] = onLinux.test;
export const beforeAll: Registrars["beforeAll"] = onLinux.beforeAll;
export const afterAll: Registrars["afterAll"] = onLinux.afterAll;
export const beforeEach: Registrars["beforeEach"] = onLinux.beforeEach;
export const afterEach: Registrars["afterEach"] = onLinux.afterEach;
// What a test file takes from bun:test beside them, so one import gives it all it declares and checks with.
export const expect: typeof bunExpect = bunExpect;
export const setDefaultTimeout: typeof bunSetDefaultTimeout = bunSetDefaultTimeout;
