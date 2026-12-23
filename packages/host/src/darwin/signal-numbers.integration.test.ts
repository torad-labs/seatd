import { constants } from "node:os";
import { expect, test } from "../_darwin-tests.ts";
import { signalNumbersOf } from "../signal-numbers.ts";

test("the macOS signal table agrees with every name the host exports", () => {
  // The runtime may omit legacy aliases; it must not disagree on the signals it names.
  expect(Object.fromEntries(signalNumbersOf("darwin"))).toMatchObject(constants.signals);
});
