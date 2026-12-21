import { expect, test } from "bun:test";
import {
  AGY_PREFIX,
  CLAUDE,
  CODEX_PREFIXES,
  fixtureText,
  fixtureWithFamilies,
  newHome,
  seatdPipe,
} from "./_model-switch-homes.ts";

/*
 * What seatd does with a Splice map it cannot use, whole or in part (16-provider-profiles.md, "Desktop model switches
 * from Splice's harness map"): never a crash and never a silent wrong program. A whole file it cannot use leaves the
 * profile's own switches in force; a row it cannot use is left out; each says why in one line.
 */

const AGY_ON = { family: "antigravity", harness: "antigravity", enabled: true };

test.each([
  [
    "a newer version",
    JSON.stringify({ version: 2, families: [] }),
    "has version 2; this seatd reads version 1",
  ],
  ["text that is no JSON object", "[1, 2", "is not a JSON object"],
  ["a map whose families is no list", JSON.stringify({ version: 1, families: {} }), "has no `families` list"],
])("%s changes nothing and says why in one line", async (_name: string, text: string, reason: string) => {
  const home = await newHome();
  const source = await home.source();
  await home.writeMap(text);

  const changes = source.refresh();

  expect(source.planSwitchesOf(CLAUDE).modelSwitches).toEqual([
    seatdPipe(home, { mode: "--acp", prefix: AGY_PREFIX }),
  ]);
  expect(changes).toEqual([{ level: "warn", message: expect.stringContaining(reason) }]);
  expect(source.describe().find((line) => line.includes("Splice's harness map"))).toContain(
    "the profile's own switches are in force",
  );
});

test("a map that cannot be read, a folder in its place, changes nothing and says why", async () => {
  const home = await newHome();
  await home.write(".splice/state/desktop-harnesses.json/inside", "");
  const source = await home.source();

  expect(source.planSwitchesOf(CLAUDE).modelSwitches).toEqual([
    seatdPipe(home, { mode: "--acp", prefix: AGY_PREFIX }),
  ]);
  const said = source.describe().find((line) => line.includes("Splice's harness map"));
  expect(said).toContain(`claude: Splice's harness map ${home.mapPath} could not be read`);
  expect(said).toContain("the profile's own switches are in force");
});

test("a row naming an unknown family, a family a second time, or no enabled flag is left out, each in a line", async () => {
  const home = await newHome();
  await home.writeMap(await fixtureText());
  const source = await home.source();
  await home.writeMap(
    await fixtureWithFamilies([
      { family: "meta", harness: "codex", enabled: true },
      { ...AGY_ON, enabled: "yes" },
      AGY_ON,
      { ...AGY_ON, enabled: false },
    ]),
  );

  const changes = source.refresh();

  expect(source.planSwitchesOf(CLAUDE).modelSwitches).toEqual([
    seatdPipe(home, { mode: "--acp", prefix: AGY_PREFIX }),
  ]);
  expect(changes.map((change) => change.message)).toEqual([
    `Splice's harness map ${home.mapPath} is read: 3 row(s)`,
    `claude: ${home.mapPath}: families[1] has no family, harness and enabled, so it is left out`,
    `claude: ${home.mapPath}: the row of family 'meta', which pipeHarnessMap.families does not name, is left out`,
    `claude: ${home.mapPath}: family 'antigravity' has a second row, which is left out`,
  ]);
});

test("a harness removed by null in harness-profiles.json that the map turns on gives no switch, and one line says so", async () => {
  const startupCodex = JSON.stringify([
    {
      provider: "claude",
      pipeHarnessMap: {
        harnesses: {
          codex: {
            prefixes: CODEX_PREFIXES,
            translator: "~/.local/bin/seatd-pipe",
            translatorArgs: ["--codex"],
            standInFlag: "--stands-in-for",
          },
        },
      },
    },
  ]);
  const home = await newHome({
    env: [["SEATD_HARNESS_PROFILES", startupCodex]],
    profiles: [{ provider: "claude", pipeHarnessMap: { harnesses: { codex: null } } }],
  });
  await home.writeMap(await fixtureText());
  const source = await home.source();

  expect(source.planSwitchesOf(CLAUDE).modelSwitches).toEqual([
    seatdPipe(home, { mode: "--acp", prefix: AGY_PREFIX }),
  ]);
  expect(source.describe()).toContain(
    "claude: family 'openai' runs on 'codex', which pipeHarnessMap.harnesses has no translator for, so it has no switch",
  );
});
