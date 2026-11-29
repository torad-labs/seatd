import { expect, test } from "bun:test";
import { testsOn } from "./_platform-tests.ts";
import { hostPlatformOf, socketPathBytesOf } from "./host-platform.ts";

test("Linux and macOS are platforms seatd runs on, by the names the runtime gives them", () => {
  expect(hostPlatformOf("linux")).toBe("linux");
  expect(hostPlatformOf("darwin")).toBe("darwin");
});

test.each(["win32", "freebsd", ""])("%p is not a platform seatd runs on", (name) => {
  expect(hostPlatformOf(name)).toBeUndefined();
});

test("tests registered on a list of platforms run where the list names this platform, and nowhere else", () => {
  const registered: string[] = [];
  testsOn(["linux", "darwin"], () => registered.push("every platform"));
  testsOn([], () => registered.push("no platform"));
  expect(registered).toEqual(["every platform"]);
});

/** `sun_path` less its NUL: Linux's un.h and macOS's sys/un.h. */
const LINUX_SOCKET_PATH_BYTES = 107;
const DARWIN_SOCKET_PATH_BYTES = 103;

test("a socket path is at most 107 bytes on Linux and 103 on macOS, sun_path less its NUL", () => {
  expect(socketPathBytesOf("linux")).toBe(LINUX_SOCKET_PATH_BYTES);
  expect(socketPathBytesOf("darwin")).toBe(DARWIN_SOCKET_PATH_BYTES);
});
