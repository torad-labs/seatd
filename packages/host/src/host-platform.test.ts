import { expect, test } from "bun:test";
import { hostPlatformOf, socketPathBytesOf } from "./host-platform.ts";

test("only Linux and macOS runtime names resolve to supported platforms", () => {
  expect(hostPlatformOf("linux")).toBe("linux");
  expect(hostPlatformOf("darwin")).toBe("darwin");
  expect(hostPlatformOf("freebsd")).toBeUndefined();
});

/** `sun_path` less its NUL: Linux's un.h and macOS's sys/un.h. */
const LINUX_SOCKET_PATH_BYTES = 107;
const DARWIN_SOCKET_PATH_BYTES = 103;

test("a socket path is at most 107 bytes on Linux and 103 on macOS, sun_path less its NUL", () => {
  expect(socketPathBytesOf("linux")).toBe(LINUX_SOCKET_PATH_BYTES);
  expect(socketPathBytesOf("darwin")).toBe(DARWIN_SOCKET_PATH_BYTES);
});
