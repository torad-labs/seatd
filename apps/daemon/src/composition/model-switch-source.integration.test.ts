import { expect, test } from "bun:test";
import type { PipeModelSwitch } from "@seatd/pipe-plan/model-switch";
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
 * A Claude Desktop pipe seat's model switches over Splice's `desktop-harnesses.json` (16-provider-profiles.md,
 * "Desktop model switches from Splice's harness map"), read from real files: the shared fixture, which is the map as
 * Splice's version 1 writer renders it (GPT models on Codex CLI by the person's choice, Antigravity on), and the
 * variants of its `families` a person makes in Splice's console.
 */

const AGY_ON = { family: "antigravity", harness: "antigravity", enabled: true };
const AGY_OFF = { family: "antigravity", harness: "antigravity", enabled: false };
const GPT_ON_CLAUDE = { family: "openai", harness: "claude-code", enabled: true };
const GPT_ON_CODEX = { family: "openai", harness: "codex", enabled: true };

test("the default switches survive a missing map and ignore a translator the shipped map hasn't configured", async () => {
  const home = await newHome();
  const source = await home.source();

  expect(source.planSwitchesOf(CLAUDE)).toEqual({
    modelSwitch: seatdPipe(home, { mode: "--agy", prefix: AGY_PREFIX }),
    modelSwitches: [seatdPipe(home, { mode: "--agy", prefix: AGY_PREFIX })],
  });
  expect(source.refresh()).toEqual([]);
  await home.writeMap(await fixtureText());
  const plan = source.planSwitchesOf(CLAUDE);
  expect(plan.modelSwitches).toEqual([seatdPipe(home, { mode: "--agy", prefix: AGY_PREFIX })]);
  expect(plan.modelSwitch).toEqual(seatdPipe(home, { mode: "--agy", prefix: AGY_PREFIX }));
  expect(source.describe()).toContain(
    "claude: family 'openai' runs on 'codex', which pipeHarnessMap.harnesses has no translator for, so it has no switch",
  );
  expect(source.describe().some((line) => line.includes("--codex"))).toBe(false);
  await home.writeMap(await fixtureWithFamilies([{ ...AGY_ON, ...{ colour: "blue" } }]));

  expect(source.refresh()).toEqual([
    { level: "info", message: `Splice's harness map ${home.mapPath} is read: 1 row(s)` },
  ]);
});

test("startup reads version 1 as text and disables switches only from the configured map path", async () => {
  const custom = ".claude-codex/state/desktop-harnesses.json";
  const map: Readonly<Record<string, unknown>> = JSON.parse(
    await fixtureWithFamilies([GPT_ON_CLAUDE, AGY_OFF]),
  );
  const disabled = JSON.stringify({ ...map, version: "1" });
  const enabled = await fixtureWithFamilies([AGY_ON]);
  const profiles = [{ provider: "claude", pipeHarnessMap: { file: `~/${custom}` } }];
  for (const [label, options, atDefault, atCustom] of [
    ["default map", {}, disabled, enabled],
    ["custom map", { profiles }, enabled, await fixtureWithFamilies([AGY_OFF])],
  ] as const) {
    const home = await newHome(options);
    await home.writeMap(atDefault);
    await home.write(custom, atCustom);
    const source = await home.source();
    expect(source.planSwitchesOf(CLAUDE), label).toEqual({
      modelSwitch: undefined,
      modelSwitches: undefined,
    });
    expect(source.describe(), label).toContain("claude: no model switches");
  }
});

test("launch, explicit reload and doctor each consume a map change once and agree on its switches", async () => {
  const home = await newHome();
  const enabled = await fixtureWithFamilies([GPT_ON_CLAUDE, AGY_ON]);
  const disabled = await fixtureWithFamilies([GPT_ON_CLAUDE, AGY_OFF]);
  await home.writeMap(enabled);
  const { source, check } = await home.wired();
  const agy = seatdPipe(home, { mode: "--agy", prefix: AGY_PREFIX });
  const off = { modelSwitch: undefined, modelSwitches: undefined };
  expect(source.planSwitchesOf(CLAUDE).modelSwitches).toEqual([agy]);
  await home.writeMap(disabled);
  expect(source.planSwitchesOf(CLAUDE)).toEqual(off);
  expect(source.refresh()).toEqual([]);

  await home.writeMap(enabled);
  expect(source.planSwitchesOf(CLAUDE).modelSwitches).toEqual([agy]);
  await home.writeMap(disabled);
  expect(source.refresh()).toEqual([
    { level: "info", message: `Splice's harness map ${home.mapPath} is read: 2 row(s)` },
  ]);
  expect(source.planSwitchesOf(CLAUDE)).toEqual(off);
  expect(source.refresh()).toEqual([]);

  await home.writeMap(enabled);
  const before = await check.check();
  expect(before.kind === "usable" && before.switches).toContain(
    `claude: ${AGY_PREFIX} starts ${home.path}/.local/bin/seatd-pipe --agy (from splice)`,
  );
  await home.writeMap(disabled);
  const after = await check.check();
  expect(after.kind === "usable" && after.switches).toContain("claude: no model switches");
  expect(source.refresh()).toEqual([]);
  expect(source.planSwitchesOf(CLAUDE)).toEqual(off);
});

test("a map removed while the daemon runs is said once, and the profile's own switch is back in force", async () => {
  const home = await newHome();
  await home.writeMap(await fixtureWithFamilies([AGY_OFF]));
  const source = await home.source();
  expect(source.planSwitchesOf(CLAUDE).modelSwitches).toBeUndefined();

  await Bun.file(home.mapPath).delete();

  expect(source.refresh()).toEqual([
    {
      level: "info",
      message: `Splice's harness map ${home.mapPath} is not there; the profile's own switches are in force`,
    },
  ]);
  expect(source.planSwitchesOf(CLAUDE).modelSwitches).toEqual([
    seatdPipe(home, { mode: "--agy", prefix: AGY_PREFIX }),
  ]);
  expect(source.refresh()).toEqual([]);
});

test("harness-profiles.json merges an args-only codex patch over inactive defaults, and its own switches win over the map", async () => {
  const override: PipeModelSwitch = {
    prefix: "claude-oai--",
    translator: "/opt/oai-bridge",
    standInFlag: "--stands-in-for",
  };
  const agyArgs = ["--agy", "--extra-settings=/etc/hooks.json"];
  const codexArgs = ["--codex", "--codex-bin=/opt/codex"];
  const home = await newHome({
    profiles: [
      {
        provider: "claude",
        pipeHarnessMap: {
          harnesses: {
            antigravity: { translatorArgs: agyArgs },
            codex: { translatorArgs: codexArgs },
          },
        },
        pipeModelSwitches: [override],
      },
    ],
  });
  await home.writeMap(await fixtureWithFamilies([GPT_ON_CODEX, AGY_ON]));
  const { source, check } = await home.wired();

  const checked = await check.check();
  expect(checked.kind).toBe("usable");
  expect(checked.kind === "usable" && checked.warnings).toEqual([]);
  expect(source.planSwitchesOf(CLAUDE).modelSwitches).toEqual([
    { ...seatdPipe(home, { mode: "--agy", prefix: AGY_PREFIX }), translatorArgs: agyArgs },
    ...["claude-openai--", "claude-codex--"].map((prefix) => ({
      ...seatdPipe(home, { mode: "--codex", prefix }),
      translatorArgs: codexArgs,
    })),
    override,
  ]);
  expect(source.describe()).toContain(
    "claude: claude-oai-- starts /opt/oai-bridge (from harness-profiles.json)",
  );
});

test("harness-profiles.json also accepts a full opt-in codex harness definition", async () => {
  const customCodex = {
    prefixes: CODEX_PREFIXES,
    translator: "/opt/codex-bridge",
    translatorArgs: ["--codex", "--fast"],
    standInFlag: "--stands-in-for",
  };
  const home = await newHome({
    profiles: [
      {
        provider: "claude",
        pipeHarnessMap: {
          harnesses: {
            codex: customCodex,
          },
        },
      },
    ],
  });
  await home.writeMap(await fixtureWithFamilies([GPT_ON_CODEX, AGY_ON]));
  const source = await home.source();

  expect(source.planSwitchesOf(CLAUDE).modelSwitches).toEqual([
    seatdPipe(home, { mode: "--agy", prefix: AGY_PREFIX }),
    ...CODEX_PREFIXES.map((prefix) => ({
      prefix,
      translator: customCodex.translator,
      translatorArgs: customCodex.translatorArgs,
      standInFlag: customCodex.standInFlag,
    })),
  ]);
});
