import { afterEach, expect, test } from "bun:test";
import { SEAT_READER_FLAG } from "#adapters/transcripts/seat-reader-child.adapter.ts";
import { type AbsolutePath, parseAbsolutePath } from "#kernel/absolute-path.ts";
import type { ScopeRoot } from "#kernel/scope-name.ts";
import { holderLaunch, ownCommandOf, placementWithheld, seatReaderLaunch } from "./own-build.ts";

/*
 * The daemon's own programs, the holder and the seat reader, start with its environment less the service manager's
 * variables (.dev/plans/macos-support, milestone 05): they speak for the daemon alone, and a holder that inherited
 * them would tell the manager it is ready in the daemon's name. Nor does the holder get the placement of a
 * seat of the daemon's own root the daemon was started in, by which a stop of that seat would end it.
 */

/** A manager's variables, named for this test alone so no other test's environment meets them. */
const MANAGER_VARIABLES = [
  `TEST_MANAGER_SOCKET_${crypto.randomUUID()}`,
  `TEST_MANAGER_RUN_${crypto.randomUUID()}`,
];
const KEPT = `TEST_KEPT_${crypto.randomUUID()}`;
/** What places a process in a seat, as this run's own environment has them when the run is inside a seat. */
const PLACEMENT = ["SEATD_SCOPE", "SEATD_SCOPE_GROUP", "PTY_SCOPE_ID"];
const PLACEMENT_BEFORE = new Map(PLACEMENT.map((name) => [name, Bun.env[name]]));

afterEach(() => {
  for (const name of [...MANAGER_VARIABLES, KEPT, ...PLACEMENT]) {
    delete Bun.env[name];
  }
  for (const [name, value] of PLACEMENT_BEFORE) {
    if (value !== undefined) {
      Bun.env[name] = value;
    }
  }
});

function testRoot(): AbsolutePath {
  const root = parseAbsolutePath("/tmp/seatd-own-build-root");
  if (!root.ok) {
    throw new Error("the test's root is not absolute");
  }
  return root.value;
}

test("no variable of the service manager's reaches the holder or the seat reader; the rest of the daemon's does", () => {
  for (const name of [...MANAGER_VARIABLES, KEPT]) {
    Bun.env[name] = "set";
  }
  for (const launch of [holderLaunch(testRoot(), MANAGER_VARIABLES), seatReaderLaunch(MANAGER_VARIABLES)]) {
    expect(MANAGER_VARIABLES.filter((name) => name in launch.env)).toEqual([]);
    expect(launch.env[KEPT]).toBe("set");
  }
});

/** Which placement variables the holder of a daemon on `root` is started with, once the daemon carries `scope`. */
function placementOfHolder(root: ScopeRoot, scope: readonly (readonly [string, string])[]): string[] {
  for (const name of PLACEMENT) {
    delete Bun.env[name];
  }
  for (const [name, value] of scope) {
    Bun.env[name] = value;
  }
  const launch = holderLaunch(testRoot(), placementWithheld(root));
  return PLACEMENT.filter((name) => name in launch.env);
}

test("a daemon started inside a seat of its own root hands that seat's placement to no holder", () => {
  const tagged = { tag: "r0a1b2c3d", isDefault: false };
  const untagged = { tag: "r0a1b2c3d", isDefault: true };
  const ownScope = "seatd-spawn-a-seat-0a1_r0a1b2c3d.scope";

  expect(
    placementOfHolder(tagged, [
      ["SEATD_SCOPE", ownScope],
      ["SEATD_SCOPE_GROUP", "a-group"],
    ]),
  ).toEqual([]);
  expect(placementOfHolder(tagged, [["PTY_SCOPE_ID", ownScope]])).toEqual([]);
  expect(placementOfHolder(untagged, [["SEATD_SCOPE", "seatd-spawn-a-seat-0a1.scope"]])).toEqual([]);
});

test("a daemon started inside a seat of another root hands the placement on, so that root's stop ends its holder too", () => {
  const root = { tag: "r0a1b2c3d", isDefault: false };

  expect(
    placementOfHolder(root, [
      ["SEATD_SCOPE", "seatd-spawn-a-seat-0a1_r99999999.scope"],
      ["SEATD_SCOPE_GROUP", "a-group"],
    ]),
  ).toEqual(["SEATD_SCOPE", "SEATD_SCOPE_GROUP"]);
  expect(placementOfHolder(root, [["SEATD_SCOPE", "seatd-spawn-a-seat-0a1.scope"]])).toEqual(["SEATD_SCOPE"]);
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
