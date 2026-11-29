import { expect as bunExpect, setDefaultTimeout as bunSetDefaultTimeout } from "bun:test";
import { type Registrars, testsFor } from "./_platform-tests.ts";
import { SEATED_PLATFORMS } from "./host-platform.ts";

/*
 * bun:test's `describe`, `test` and hooks for a test of a whole daemon, holder or seat: as bun:test's own where a seat
 * can be started (SEATED_PLATFORMS), and registering nothing elsewhere, never a skip. A file takes them from here in
 * place of bun:test's (.dev/plans/macos-support, milestone 08, class C); since milestone 13 the list holds Linux and
 * macOS both.
 */

const seated = testsFor(SEATED_PLATFORMS);

export const describe: Registrars["describe"] = seated.describe;
export const test: Registrars["test"] = seated.test;
export const beforeAll: Registrars["beforeAll"] = seated.beforeAll;
export const afterAll: Registrars["afterAll"] = seated.afterAll;
export const beforeEach: Registrars["beforeEach"] = seated.beforeEach;
export const afterEach: Registrars["afterEach"] = seated.afterEach;
// What a test file takes from bun:test beside them, so one import gives it all it declares and checks with.
export const expect: typeof bunExpect = bunExpect;
export const setDefaultTimeout: typeof bunSetDefaultTimeout = bunSetDefaultTimeout;
