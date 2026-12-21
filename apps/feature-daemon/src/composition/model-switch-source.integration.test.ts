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

test("with no map there, the plan carries the profile's own switches exactly as before the map, silently", async () => {
  const home = await newHome();
  const source = await home.source();

  expect(source.planSwitchesOf(CLAUDE)).toEqual({
    modelSwitch: seatdPipe(home, { mode: "--acp", prefix: AGY_PREFIX }),
    modelSwitches: [seatdPipe(home, { mode: "--acp", prefix: AGY_PREFIX })],
  });
  expect(source.refresh()).toEqual([]);
});

test("even when Splice's map selects Codex for GPT models, shipped defaults keep GPT on Claude Code", async () => {
  const home = await newHome();
  await home.writeMap(await fixtureText());
  const source = await home.source();

  const plan = source.planSwitchesOf(CLAUDE);
  expect(plan.modelSwitches).toEqual([seatdPipe(home, { mode: "--acp", prefix: AGY_PREFIX })]);
  expect(plan.modelSwitch).toEqual(seatdPipe(home, { mode: "--acp", prefix: AGY_PREFIX }));
  expect(source.describe()).toContain(
    "claude: family 'openai' runs on 'codex', which pipeHarnessMap.harnesses has no translator for, so it has no switch",
  );
  expect(source.describe().some((line) => line.includes("--codex"))).toBe(false);
});

test("the keys seatd does not read, at either level, are passed over without a word", async () => {
  const home = await newHome();
  await home.writeMap(await fixtureText());
  const source = await home.source();
  await home.writeMap(await fixtureWithFamilies([{ ...AGY_ON, ...{ colour: "blue" } }]));

  expect(source.refresh()).toEqual([
    { level: "info", message: `Splice's harness map ${home.mapPath} is read: 1 row(s)` },
  ]);
});

test("a map that turns Antigravity off, with GPT on Claude Code, leaves no switch at all", async () => {
  const home = await newHome();
  await home.writeMap(await fixtureWithFamilies([GPT_ON_CLAUDE, AGY_OFF]));
  const source = await home.source();

  expect(source.planSwitchesOf(CLAUDE)).toEqual({ modelSwitch: undefined, modelSwitches: undefined });
  expect(source.describe()).toContain("claude: no model switches");
});

test("GPT stays on Claude Code unless the map says Codex", async () => {
  const home = await newHome();
  await home.writeMap(await fixtureWithFamilies([GPT_ON_CLAUDE, AGY_ON]));
  const source = await home.source();

  expect(source.planSwitchesOf(CLAUDE).modelSwitches).toEqual([
    seatdPipe(home, { mode: "--acp", prefix: AGY_PREFIX }),
  ]);
});

test("a change Splice makes reaches the next pipe seat's plan with no reload, and is logged once", async () => {
  const home = await newHome();
  await home.writeMap(await fixtureWithFamilies([GPT_ON_CLAUDE, AGY_ON]));
  const source = await home.source();
  expect(source.planSwitchesOf(CLAUDE).modelSwitches).toHaveLength(1);
  await home.writeMap(await fixtureWithFamilies([GPT_ON_CLAUDE, AGY_OFF]));

  expect(source.planSwitchesOf(CLAUDE)).toEqual({ modelSwitch: undefined, modelSwitches: undefined });
  expect(source.refresh()).toEqual([]);
});

test("a reload looks at the map again and says what changed, once", async () => {
  const home = await newHome();
  await home.writeMap(await fixtureWithFamilies([GPT_ON_CLAUDE, AGY_ON]));
  const source = await home.source();
  await home.writeMap(await fixtureWithFamilies([GPT_ON_CLAUDE, AGY_OFF]));

  const changes = source.refresh();

  expect(changes).toEqual([
    { level: "info", message: `Splice's harness map ${home.mapPath} is read: 2 row(s)` },
  ]);
  expect(source.planSwitchesOf(CLAUDE).modelSwitches).toBeUndefined();
  expect(source.refresh()).toEqual([]);
});

test("version 1 written as a string is version 1", async () => {
  const home = await newHome();
  const map: Readonly<Record<string, unknown>> = JSON.parse(await fixtureWithFamilies([AGY_OFF]));
  await home.writeMap(JSON.stringify({ ...map, version: "1" }));
  const source = await home.source();

  expect(source.planSwitchesOf(CLAUDE).modelSwitches).toBeUndefined();
});

test("harness-profiles.json merges an args-only codex patch over inactive defaults, and its own switches win over the map", async () => {
  const override: PipeModelSwitch = {
    prefix: "claude-oai--",
    translator: "/opt/oai-bridge",
    standInFlag: "--stands-in-for",
  };
  const agyArgs = ["--acp", "--extra-settings=/etc/hooks.json"];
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
    { ...seatdPipe(home, { mode: "--acp", prefix: AGY_PREFIX }), translatorArgs: agyArgs },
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
    seatdPipe(home, { mode: "--acp", prefix: AGY_PREFIX }),
    ...CODEX_PREFIXES.map((prefix) => ({
      prefix,
      translator: customCodex.translator,
      translatorArgs: customCodex.translatorArgs,
      standInFlag: customCodex.standInFlag,
    })),
  ]);
});

test("the map's path is the profile's to set, so an install whose Splice state is elsewhere names it", async () => {
  const home = await newHome({
    profiles: [
      { provider: "claude", pipeHarnessMap: { file: "~/.claude-codex/state/desktop-harnesses.json" } },
    ],
  });
  await home.write(".claude-codex/state/desktop-harnesses.json", await fixtureWithFamilies([AGY_OFF]));
  const source = await home.source();

  expect(source.planSwitchesOf(CLAUDE).modelSwitches).toBeUndefined();
});

test("seatd doctor's profiles check refreshes the harness map on disk before describing switches", async () => {
  const home = await newHome();
  await home.writeMap(await fixtureWithFamilies([GPT_ON_CLAUDE, AGY_ON]));
  const { check } = await home.wired();
  const before = await check.check();
  expect(before.kind === "usable" && before.switches).toContain(
    `claude: ${AGY_PREFIX} starts ${home.path}/.local/bin/seatd-pipe --acp (from splice)`,
  );

  await home.writeMap(await fixtureWithFamilies([GPT_ON_CLAUDE, AGY_OFF]));
  const after = await check.check();
  expect(after.kind === "usable" && after.switches).toContain("claude: no model switches");
});
