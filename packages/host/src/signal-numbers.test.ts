import { expect, test } from "bun:test";
import { signalNumbersOf } from "./signal-numbers.ts";

test("names only one platform has are in that platform's table alone", () => {
  expect(signalNumbersOf("linux").has("SIGPWR")).toBe(true);
  expect(signalNumbersOf("darwin").has("SIGPWR")).toBe(false);
  expect(signalNumbersOf("darwin").has("SIGINFO")).toBe(true);
  expect(signalNumbersOf("linux").has("SIGINFO")).toBe(false);
});
