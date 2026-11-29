import { constants } from "node:os";
import { describe, expect, test } from "../_darwin-tests.ts";
import { signalNumbersOf } from "../signal-numbers.ts";

/*
 * macOS's signal table against the numbers the running host gives (.dev/plans/macos-support, milestone 07): a wrong
 * number fails here, on the platform it is wrong for. Every signal the host names is in the table with the host's
 * number; the table may also hold a name the runtime does not list, SIGEMT, which a program can still be ended by.
 */

const HOST_SIGNALS: readonly (readonly [string, number])[] = Object.entries(constants.signals);

describe("macOS's signal numbers", () => {
  test.each(HOST_SIGNALS)("%s is %d, as the host says", (name, number) => {
    expect(signalNumbersOf("darwin").get(name)).toBe(number);
  });
});
