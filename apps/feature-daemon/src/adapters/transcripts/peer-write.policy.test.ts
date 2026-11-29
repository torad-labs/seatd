import { expect, test } from "bun:test";
import { incompletePeerWrite } from "./peer-write.policy.ts";

test("an incomplete native connection with zero accepted bytes remains safe to retry", () => {
  expect(incompletePeerWrite(0, "socket closed")).toEqual({
    kind: "refused",
    reason: "socket closed",
    retryable: true,
  });
});
const PARTIAL_WRITE_BYTES = 1000;
test.each([1, PARTIAL_WRITE_BYTES])(
  "an incomplete native connection with %i accepted bytes is uncertain and never retryable",
  (bytes) => {
    expect(incompletePeerWrite(bytes, "socket closed")).toEqual({
      kind: "uncertain",
      reason: "socket closed",
    });
  },
);
