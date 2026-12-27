import { expect, test } from "bun:test";
import { incompletePeerWrite } from "./peer-write.policy.ts";

test("an incomplete native write is safe to retry only while no byte of it was accepted", () => {
  expect(incompletePeerWrite(0, "socket closed")).toEqual({
    kind: "refused",
    reason: "socket closed",
    retryable: true,
  });
  expect(incompletePeerWrite(1, "socket closed")).toEqual({ kind: "uncertain", reason: "socket closed" });
});
