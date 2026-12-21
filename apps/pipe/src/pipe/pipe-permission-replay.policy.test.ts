import { expect, test } from "bun:test";
import type { JsonRecord } from "../acp/acp.types.ts";
import { wireObject } from "../acp/acp-json.policy.ts";
import { boundLaunchOf, folderBindingOf } from "./pipe-permission-replay.policy.ts";

/*
 * What a model switch gives the next program of the folders Desktop granted (#135): a launch folder is bound at the
 * first permissions write taken and kept through every later one, so a later write that names no folder does not
 * bring back a launch folder whose link moved. The file system is the edge: `realPlaceOf` is a table the test moves.
 */

const ARGS: readonly string[] = ["--add-dir", "/work/launched", "/work/stays", "--verbose"];

function writeOf(permissions: JsonRecord): string {
  return JSON.stringify(
    wireObject([
      ["type", "control_request"],
      ["request_id", "w"],
      ["request", { subtype: "apply_flag_settings", settings: { permissions } }],
    ]),
  );
}

test("a later write keeps the launch folders as the first write bound them", () => {
  const links = new Map([["/work/launched", "/work/first-place"]]);
  const realPlaceOf = (path: string): string | undefined => links.get(path) ?? path;
  const first = folderBindingOf(
    writeOf({ deny: ["WebFetch"] }),
    { args: ARGS, home: undefined, bound: undefined },
    realPlaceOf,
  );
  links.set("/work/launched", "/etc");
  const later = folderBindingOf(
    writeOf({ deny: ["WebSearch"] }),
    { args: ARGS, home: undefined, bound: first?.launchPlaces },
    realPlaceOf,
  );
  const launch = { initial: { plainArgs: ARGS }, folderBinding: later, deps: { realPlaceOf } };
  expect(boundLaunchOf(launch).plainArgs).toEqual(["--add-dir=/work/stays", "--verbose"]);
});

test("with no write taken, the launch arguments are given as they were", () => {
  const launch = {
    initial: { plainArgs: ARGS },
    folderBinding: undefined,
    deps: { realPlaceOf: (): undefined => undefined },
  };
  expect(boundLaunchOf(launch).plainArgs).toEqual(ARGS);
});
