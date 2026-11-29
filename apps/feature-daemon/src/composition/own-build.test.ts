import { afterEach, expect, test } from "bun:test";
import { SEAT_READER_FLAG } from "#adapters/transcripts/seat-reader-child.adapter.ts";
import { parseAbsolutePath } from "#kernel/absolute-path.ts";
import { holderLaunch, ownCommandOf, seatReaderLaunch } from "./own-build.ts";

/*
 * The daemon's own programs, the holder and the seat reader, start with its environment less the service manager's
 * variables (.dev/plans/macos-support, milestone 05): they speak for the daemon alone, and a holder that inherited
 * them would tell the manager it is ready in the daemon's name.
 */

/** A manager's variables, named for this test alone so no other test's environment meets them. */
const MANAGER_VARIABLES = [
  `TEST_MANAGER_SOCKET_${crypto.randomUUID()}`,
  `TEST_MANAGER_RUN_${crypto.randomUUID()}`,
];
const KEPT = `TEST_KEPT_${crypto.randomUUID()}`;

afterEach(() => {
  for (const name of [...MANAGER_VARIABLES, KEPT]) {
    delete Bun.env[name];
  }
});

test("no variable of the service manager's reaches the holder or the seat reader; the rest of the daemon's does", () => {
  for (const name of [...MANAGER_VARIABLES, KEPT]) {
    Bun.env[name] = "set";
  }
  const root = parseAbsolutePath("/tmp/seatd-own-build-root");
  if (!root.ok) {
    throw new Error("the test's root is not absolute");
  }
  for (const launch of [holderLaunch(root.value, MANAGER_VARIABLES), seatReaderLaunch(MANAGER_VARIABLES)]) {
    expect(MANAGER_VARIABLES.filter((name) => name in launch.env)).toEqual([]);
    expect(launch.env[KEPT]).toBe("set");
  }
});

test("ownCommandOf routes multi-call seatd by subcommand and falls back to sibling binaries when dereferenced as seatd-daemon", () => {
  const holder = {
    executable: "seatd-holder",
    multicallSubcommand: "holder",
    sourceEntry: "terminal-holder/src/main.ts",
    args: [],
    without: [],
  };
  const reader = {
    executable: undefined,
    multicallSubcommand: "daemon",
    sourceEntry: "feature-daemon/src/main.ts",
    args: [SEAT_READER_FLAG],
    without: [],
  };
  expect(
    ownCommandOf(holder, {
      execPath: "/opt/seatd/seatd",
      moduleDir: "/$bunfs/root",
      isMulticall: true,
    }),
  ).toEqual(["/opt/seatd/seatd", "holder"]);
  expect(
    ownCommandOf(reader, {
      execPath: "/opt/seatd/seatd",
      moduleDir: "/$bunfs/root",
      isMulticall: true,
    }),
  ).toEqual(["/opt/seatd/seatd", "daemon", SEAT_READER_FLAG]);
  expect(
    ownCommandOf(holder, {
      execPath: "/opt/seatd/seatd-daemon",
      moduleDir: "/$bunfs/root",
      isMulticall: true,
    }),
  ).toEqual(["/opt/seatd/seatd-holder"]);
  expect(
    ownCommandOf(reader, {
      execPath: "/opt/seatd/seatd-daemon",
      moduleDir: "/$bunfs/root",
      isMulticall: true,
    }),
  ).toEqual(["/opt/seatd/seatd-daemon", SEAT_READER_FLAG]);
});
