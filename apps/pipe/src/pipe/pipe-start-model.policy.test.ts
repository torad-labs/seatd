import { expect, test } from "bun:test";
import {
  CARBON,
  CARBON_MAX_EFFORT,
  desktopArgs,
  FABLE,
  FABLE_LAUNCH,
  NEON,
  OPUS,
  PICKER,
} from "./_pipe-start-scene.ts";
import {
  effortFor,
  isEffort,
  isExactModel,
  isSameModel,
  listedIdOf,
  permissionModeOfArgs,
  pickerFormOf,
  pickerModelsOf,
  windowTagOf,
} from "./pipe-start-model.policy.ts";

/*
 * What a `start_session` call may name (32-pipe-seats.md section 2.1): whether the picker lists the name the
 * caller gave, the picker's list as Desktop hands it to a launch, and the effort a model allows.
 */

const NOT_A_MODEL = 7;
/** Names of no listed model. Desktop starts each on the caller's model with nothing said, so each is refused here. */
const DROPPED_BY_DESKTOP = [
  ["a family word", "opus"],
  ["a short name", "gem-4-neon"],
  ["a form Desktop once registered", "claude--claude-opus-5-5"],
  ["a model the list does not hold", "claude-haiku-4-5"],
  ["a bracket that is no window tag", `${OPUS}[max]`],
  ["an invented id", "claude-invented-9"],
  ["a blank", "   "],
] as const;
test("picker lookup resolves dates, windows and letter case, and guesses at no other spelling", () => {
  const dated = "claude-opus-5-5-20261001";
  for (const [name, expected] of [
    [FABLE, FABLE],
    [NEON, NEON],
    [FABLE_LAUNCH, FABLE],
    [`${NEON}[200k]`, NEON],
    [dated, OPUS],
    [`${dated}[1m]`, OPUS],
    ["Claude-Opus-5-5", OPUS],
    ["CLAUDE-OPUS-5-5-20261001[1M]", OPUS],
  ] as const) {
    expect(listedIdOf(name, PICKER), name).toBe(expected);
  }
  expect(listedIdOf(OPUS, [dated, FABLE])).toBe(dated);
  // Two listed ids that differ only in case: the one written as listed is taken, and any other could be either.
  expect(listedIdOf("Neon", ["neon", "Neon"])).toBe("Neon");
  expect(listedIdOf("NEON", ["neon", "Neon"])).toBeUndefined();
  for (const [what, name] of DROPPED_BY_DESKTOP) {
    expect(listedIdOf(name, PICKER), `${what}: "${name}"`).toBeUndefined();
  }
  expect(listedIdOf("claude-invented-9", [])).toBe("claude-invented-9");
});

test("only a managed list contributes models, in order and in either spelling of the flag", () => {
  const settings = JSON.stringify({ availableModels: [OPUS, NEON] });
  const mixed = JSON.stringify({ availableModels: [OPUS, NOT_A_MODEL, null, "", NEON] });
  for (const [args, expected] of [
    [
      ["--managed-settings", settings],
      [OPUS, NEON],
    ],
    [[`--managed-settings=${settings}`], [OPUS, NEON]],
    [desktopArgs({ model: FABLE_LAUNCH }), PICKER],
    [
      ["--managed-settings", mixed],
      [OPUS, NEON],
    ],
    [["--managed-settings", "{not json"], []],
    [["--managed-settings=[1,2]"], []],
    [["--managed-settings", '{"availableModels":"opus"}'], []],
    [["--model", OPUS], []],
    [["--managed-settings"], []],
  ] as const) {
    const models = pickerModelsOf(args);
    expect(models, args.join(" ")).toEqual([...expected]);
    expect(listedIdOf(OPUS, models), args.join(" ")).toBe(OPUS);
  }
});

test("picker equivalence ignores case but exact launch confirmation requires it", () => {
  for (const [one, other, same, exact] of [
    [OPUS, OPUS, true, true],
    [OPUS, "claude-opus-5-5-20261001", true, true],
    [`${OPUS}[1m]`, OPUS, true, true],
    [FABLE, FABLE_LAUNCH, true, true],
    ["Claude-Opus-5-5", OPUS, true, false],
    ["CLAUDE-OPUS-5-5-20261001", OPUS, true, false],
    [OPUS, FABLE, false, false],
    [NEON, "gem-4-neon", false, false],
    [undefined, OPUS, false, false],
    [OPUS, undefined, false, false],
    [undefined, undefined, false, false],
  ] as const) {
    const pair = `${one} vs ${other}`;
    expect(isSameModel(one, other), pair).toBe(same);
    expect(isExactModel(one, other), pair).toBe(exact);
  }
});

test("only a final bracketed number of thousands or millions is a window tag", () => {
  expect(windowTagOf(FABLE_LAUNCH)).toBe("[1m]");
  expect(windowTagOf(" claude-opus-5-5[200k] ")).toBe("[200k]");
  expect(windowTagOf(FABLE)).toBe("");
  expect(windowTagOf("claude-[1m]-fable")).toBe("");
  expect(windowTagOf("claude-opus-5-5[1M]")).toBe("[1M]");
  expect(windowTagOf("claude-opus-5-5[max]")).toBe("");
  expect(windowTagOf("claude-opus-5-5[1]")).toBe("");
  expect(windowTagOf("claude-opus-5-5[m]")).toBe("");
  expect(pickerFormOf("claude-opus-5-5[max]")).toBe("claude-opus-5-5[max]");
  expect(pickerFormOf(" claude-opus-5-5[200k] ")).toBe(OPUS);
});

test("only recognized efforts above a valid per-model cap are lowered", () => {
  const args = desktopArgs({ model: FABLE_LAUNCH });
  for (const [level, valid, capped] of [
    ["low", true, "low"],
    ["medium", true, "medium"],
    ["high", true, "high"],
    ["xhigh", true, CARBON_MAX_EFFORT],
    ["max", true, CARBON_MAX_EFFORT],
    ["turbo", false, "turbo"],
    ["HIGH", false, "HIGH"],
    ["", false, ""],
  ] as const) {
    expect(isEffort(level), level).toBe(valid);
    expect(effortFor(args, CARBON, level), level).toBe(capped);
    expect(effortFor(args, `${CARBON}[1m]`, level), level).toBe(capped);
    expect(effortFor(args, FABLE, level), level).toBe(level);
  }
  expect(isEffort(undefined)).toBe(false);
  const capped = JSON.stringify({ modelSettings: { [CARBON]: { maxEffortLevel: "ludicrous" } } });
  for (const argv of [["--effort=high"], ["--settings", capped], ["--settings", "{broken"]]) {
    expect(effortFor(argv, CARBON, "max"), argv.join(" ")).toBe("max");
  }
});

test("the permission mode a launch started in is read in either spelling of its flag", () => {
  expect(permissionModeOfArgs(["--permission-mode", "plan"])).toBe("plan");
  expect(permissionModeOfArgs(["--permission-mode=bypassPermissions"])).toBe("bypassPermissions");
  expect(permissionModeOfArgs(desktopArgs({ model: FABLE_LAUNCH, mode: "acceptEdits" }))).toBe("acceptEdits");
  expect(permissionModeOfArgs(["--model", FABLE])).toBeUndefined();
});
