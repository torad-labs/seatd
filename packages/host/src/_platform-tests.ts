import { afterAll, afterEach, beforeAll, beforeEach, describe, test } from "bun:test";
import { type HostPlatform, hostPlatformOf } from "./host-platform.ts";

/** One platform, or the list of them, as `SEATED_PLATFORMS` is. */
const listOf = (platforms: HostPlatform | readonly HostPlatform[]): readonly HostPlatform[] => {
  if (typeof platforms === "string") {
    return [platforms];
  }
  return platforms;
};

/** Whether the platform the tests run on is among `platforms`. */
const isHere = (platforms: HostPlatform | readonly HostPlatform[]): boolean => {
  const here = hostPlatformOf(process.platform);
  return here !== undefined && listOf(platforms).includes(here);
};

/** `register`, called as it is and in each of its forms (`.each`, `.if`, `.skip`, …), registering nothing. */
const inert = <Register extends object>(register: Register): Register => {
  const quiet: Register = new Proxy(register, {
    apply: (): Register => quiet,
    get: (): Register => quiet,
  });
  return quiet;
};

/** What a test file declares its tests and their hooks with, as bun:test gives them. */
export interface Registrars {
  readonly describe: typeof describe;
  readonly test: typeof test;
  readonly beforeAll: typeof beforeAll;
  readonly afterAll: typeof afterAll;
  readonly beforeEach: typeof beforeEach;
  readonly afterEach: typeof afterEach;
}

/**
 * Registers the tests `register` declares on the platforms named, one or a list, and nothing anywhere else: never a
 * skip. The whole check refuses any skipped test (scripts/check.ts), and `describe.skipIf` registers one, so a suite
 * that belongs to one platform would fail the check on the other. On a platform named `register` runs as written.
 */
export function testsOn(platforms: HostPlatform | readonly HostPlatform[], register: () => void): void {
  if (isHere(platforms)) {
    register();
  }
}

/**
 * bun:test's `describe`, `test` and hooks for a test file whose every test belongs to the platforms named, one or a
 * list: as they are on those platforms, and registering nothing anywhere else, never a skip. `_seated-tests.ts` and
 * `_linux-tests.ts` export them for the two lists in use, so a whole file belongs to a platform by where it imports
 * them from, and its tests read as they always did.
 */
export function testsFor(platforms: HostPlatform | readonly HostPlatform[]): Registrars {
  if (isHere(platforms)) {
    return { describe, test, beforeAll, afterAll, beforeEach, afterEach };
  }
  return {
    describe: inert(describe),
    test: inert(test),
    beforeAll: inert(beforeAll),
    afterAll: inert(afterAll),
    beforeEach: inert(beforeEach),
    afterEach: inert(afterEach),
  };
}

/**
 * The value `values` names for the platform the test runs on, for a test that states one of the platform's own
 * constants, such as a termios flag's bit. A platform seatd does not run on has none, and the test stops there.
 */
export function ofThisPlatform<Value>(values: Readonly<Record<HostPlatform, Value>>): Value {
  const here = hostPlatformOf(process.platform);
  if (here === undefined) {
    throw new Error(`seatd's tests run on Linux and macOS; this is ${process.platform}`);
  }
  return values[here];
}
