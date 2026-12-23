import { expect, test } from "bun:test";
import { incompletePeerWrite } from "./peer-write.policy.ts";

test("an incomplete native connection with zero accepted bytes remains safe to retry", () => {
  expect(incompletePeerWrite(0, "socket closed")).toEqual({
    kind: "refused",
    reason: "socket closed",
    retryable: true,
  });
});

test("even the first accepted byte makes an incomplete write unsafe to retry", () => {
  expect(incompletePeerWrite(1, "socket closed")).toEqual({
    kind: "uncertain",
    reason: "socket closed",
  });
});
