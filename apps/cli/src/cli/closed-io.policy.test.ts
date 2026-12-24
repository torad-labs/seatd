import { expect, test } from "bun:test";
import { isClosedIoError } from "./closed-io.policy.ts";

/** Which failures of a write to the terminal or its stream mean the terminal is simply gone, and need no word. */

const GONE_CODES = [
  "EBADF",
  "ENOTTY",
  "EIO",
  "EPIPE",
  "ENXIO",
  "ENODEV",
  "ECONNRESET",
  "ERR_STREAM_DESTROYED",
  "ERR_SOCKET_CLOSED",
];

test("a closed stream requires a recognized error code or, if absent, an error beginning with that code", () => {
  for (const code of GONE_CODES) {
    expect(isClosedIoError(Object.assign(new Error("closed"), { code })), code).toBe(true);
  }
  expect(isClosedIoError(Object.assign(new Error("EPIPE: said in words"), { code: "EACCES" }))).toBe(false);
  expect(isClosedIoError(new Error("EPIPE: broken pipe, write"))).toBe(true);
  expect(isClosedIoError(new Error("ERR_SOCKET_CLOSED: the socket is closed"))).toBe(true);
  expect(isClosedIoError(new Error("write after EPIPE"))).toBe(false);
  expect(isClosedIoError(new Error("the disk is full"))).toBe(false);
  expect(isClosedIoError("EPIPE")).toBe(false);
  expect(isClosedIoError(null)).toBe(false);
});
