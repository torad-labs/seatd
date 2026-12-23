import { constants } from "node:os";
import { expect, test } from "../_linux-tests.ts";
import { signalNumbersOf } from "../signal-numbers.ts";

test("the Linux signal table agrees with every name the host exports", () => {
  // The runtime may omit legacy aliases; it must not disagree on the signals it names.
  expect(Object.fromEntries(signalNumbersOf("linux"))).toMatchObject(constants.signals);
});
