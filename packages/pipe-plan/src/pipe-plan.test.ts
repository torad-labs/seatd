import { describe, expect, test } from "bun:test";
import { composeModelSwitches, readDesktopHarnessMap, type SwitchLayers } from "./pipe-plan.ts";

/*
 * How a program's model switches are laid from their sources (16-provider-profiles.md, "Desktop model switches from
 * Splice's harness map"), for the rows of Splice's map that only a hand-edited file holds.
 */

const AGY = {
  prefixes: ["claude-antigravity--"],
  translator: "/bin/agy-bridge",
  standInFlag: "--stands-in-for",
};

function layersOver(families: readonly unknown[]): SwitchLayers {
  return {
    live: undefined,
    defaults: undefined,
    overrides: undefined,
    program: "claude-code",
    families: ["antigravity", "constructor"],
    harnesses: { antigravity: AGY },
    map: readDesktopHarnessMap(JSON.stringify({ version: 1, families })),
  };
}

describe("model switches from Splice's map", () => {
  test("only an unknown harness explains its missing switch; the default needs no translation", () => {
    const composed = composeModelSwitches(
      layersOver([{ family: "constructor", harness: "toString", enabled: true }]),
    );

    expect(composed.switches).toEqual([]);
    expect(composed.notes).toEqual([
      "family 'constructor' runs on 'toString', which pipeHarnessMap.harnesses has no translator for, so it has no switch",
    ]);
    const native = composeModelSwitches(
      layersOver([{ family: "antigravity", harness: "claude-code", enabled: true }]),
    );

    expect(native).toEqual({ switches: [], notes: [] });
  });
});
