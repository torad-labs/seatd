import { afterAll, beforeAll, expect, test } from "bun:test";
import { parseSeatGroup, type SeatGroup } from "#kernel/seat-group.ts";
import { LIMITS, newScopes, seatNamed } from "./_seat-scopes-fixtures.ts";
import { scratchFolders } from "./_seat-scopes-host.ts";

/*
 * A seat placed in a group (28-seat-groups.md): its scope starts in the group's slice, `app-seatd-<group>.slice`,
 * which systemd nests inside `app-seatd.slice` by its dashes, under the caps the spawn asked of the scope itself.
 * A seat with no group starts directly in `app-seatd.slice`, so every seat stays under the fleet's outer slice.
 * `prepare` needs no systemd, only programs to find, so this runs on every host.
 */

const CPU_WEIGHT = 20;
const IO_WEIGHT = 30;

/** The stand-in folder this file makes, which afterAll removes. */
const scratch = scratchFolders();
let toolsFolder = "";
beforeAll(async () => {
  toolsFolder = await scratch.folderWith(["systemd-run", "true"], ["systemctl", "true"], ["choom", "true"]);
});
afterAll(scratch.removeAll);

function groupNamed(raw: string): SeatGroup {
  const group = parseSeatGroup(raw);
  if (!group.ok) {
    throw new Error(`test group ${raw} is refused`);
  }
  return group.value;
}

/** The `systemd-run` options a launch starts with, before the command. */
function runOptions(argv: readonly string[] | undefined): readonly string[] {
  const all = argv ?? [];
  return all.slice(0, all.indexOf("--"));
}

test("a seat in a group runs in the group's slice, under the weights it asks for", () => {
  const { scopes } = newScopes({ binaryDirectories: [toolsFolder] });
  const launch = scopes.prepare(
    seatNamed("grouped"),
    { ...LIMITS, cpuWeight: CPU_WEIGHT, ioWeight: IO_WEIGHT },
    { group: groupNamed("space-programs") },
  );
  const options = runOptions(launch?.argvPrefix);
  expect(options).toContain("--slice=app-seatd-space-programs.slice");
  const properties = options.map((argument) => argument.split("="));
  expect(properties).toContainEqual(["CPUWeight", String(CPU_WEIGHT)]);
  expect(properties).toContainEqual(["IOWeight", String(IO_WEIGHT)]);
});

test("a seat with no group runs in app-seatd.slice, under the fleet's outer slice", () => {
  const { scopes } = newScopes({ binaryDirectories: [toolsFolder] });
  const options = runOptions(scopes.prepare(seatNamed("ungrouped"), LIMITS, {})?.argvPrefix);
  expect(options.filter((argument) => argument.startsWith("--slice"))).toEqual(["--slice=app-seatd.slice"]);
});
