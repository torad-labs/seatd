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
  SOL,
} from "./_pipe-start-scene.ts";
import {
  effortFor,
  isEffort,
  isSameModel,
  permissionModeOfArgs,
  pickerFormOf,
  pickerModelsOf,
  resolveModel,
  unknownModelTextOf,
  windowTagOf,
} from "./pipe-start-model.policy.ts";

/*
 * What a `start_session` call may name (32-pipe-seats.md section 2.1): the model the picker lists for a name the
 * caller gave, the picker's list as Desktop hands it to a launch, and the effort a model allows.
 */

const OTHER_NEON = "claude-oai--gem-4-neon";
const NOT_A_MODEL = 7;

test("a model the picker lists resolves to itself", () => {
  expect(resolveModel(FABLE, PICKER)).toBe(FABLE);
});

test("a context-window tag is ignored when a name is matched to the picker's list", () => {
  expect(resolveModel(FABLE_LAUNCH, PICKER)).toBe(FABLE);
  expect(resolveModel(`${NEON}[200k]`, PICKER)).toBe(NEON);
});

test("a dated name and a name in another case resolve to the id the picker lists", () => {
  expect(resolveModel("claude-opus-5-5-20261101", PICKER)).toBe(OPUS);
  expect(resolveModel("Claude-Opus-5-5", PICKER)).toBe(OPUS);
  expect(resolveModel("CLAUDE-OPUS-5-5-20261101[1m]", PICKER)).toBe(OPUS);
});

test("a bare name resolves to the one listed id that is that name behind a provider's prefix", () => {
  expect(resolveModel("gem-4-neon", PICKER)).toBe(NEON);
  expect(resolveModel("6.2-SOL", PICKER)).toBe(SOL);
  expect(resolveModel("gem-4-neon[1m]", PICKER)).toBe(NEON);
});

test("a family word resolves to the one listed id that holds it as a whole word of its name", () => {
  expect(resolveModel("opus", PICKER)).toBe(OPUS);
  expect(resolveModel("Sonnet", PICKER)).toBe("claude-sonnet-5-5");
  expect(resolveModel("neon[1m]", PICKER)).toBe(NEON);
});

test("a bare name two listed ids both hold resolves to nothing", () => {
  expect(resolveModel("gem-4-neon", [NEON, OTHER_NEON, OPUS])).toBeUndefined();
  expect(resolveModel("gem-4", PICKER)).toBeUndefined();
  expect(resolveModel("claude", PICKER)).toBeUndefined();
});

test("a name that is only part of a word of a listed id resolves to nothing", () => {
  expect(resolveModel("claude-invented-9", PICKER)).toBeUndefined();
  expect(resolveModel("opu", PICKER)).toBeUndefined();
  expect(resolveModel("laude-opus", PICKER)).toBeUndefined();
  expect(resolveModel("   ", PICKER)).toBeUndefined();
});

test("a launch that was given no list resolves every name to its picker form, for Desktop to judge", () => {
  expect(resolveModel("claude-invented-9", [])).toBe("claude-invented-9");
  expect(resolveModel(`  ${FABLE_LAUNCH} `, [])).toBe(FABLE);
});

test("the picker's list is read from the managed settings in either spelling of the flag", () => {
  const settings = JSON.stringify({ availableModels: [OPUS, NEON] });

  expect(pickerModelsOf(["--managed-settings", settings])).toEqual([OPUS, NEON]);
  expect(pickerModelsOf([`--managed-settings=${settings}`])).toEqual([OPUS, NEON]);
  expect(pickerModelsOf(desktopArgs({ model: FABLE_LAUNCH }))).toEqual([...PICKER]);
});

test("a launch with malformed, absent or oddly shaped managed settings lists no models", () => {
  expect(pickerModelsOf(["--managed-settings", "{not json"])).toEqual([]);
  expect(pickerModelsOf(["--managed-settings=[1,2]"])).toEqual([]);
  expect(pickerModelsOf(["--managed-settings", '{"availableModels":"opus"}'])).toEqual([]);
  expect(pickerModelsOf(["--model", OPUS])).toEqual([]);
  expect(pickerModelsOf(["--managed-settings"])).toEqual([]);
});

test("only text ids are taken from the picker's list", () => {
  const settings = JSON.stringify({ availableModels: [OPUS, NOT_A_MODEL, null, "", NEON] });

  expect(pickerModelsOf(["--managed-settings", settings])).toEqual([OPUS, NEON]);
});

test("two names are one model whatever their window tag, date or case, and a missing name is none", () => {
  expect(isSameModel(FABLE, FABLE_LAUNCH)).toBe(true);
  expect(isSameModel("claude-opus-5-5-20261101", OPUS)).toBe(true);
  expect(isSameModel("CLAUDE-OPUS-5-5", OPUS)).toBe(true);
  expect(isSameModel(OPUS, FABLE)).toBe(false);
  expect(isSameModel(NEON, "gem-4-neon")).toBe(false);
  expect(isSameModel(undefined, OPUS)).toBe(false);
  expect(isSameModel(OPUS, undefined)).toBe(false);
  expect(isSameModel(undefined, undefined)).toBe(false);
});

test("a model's context-window tag is the bracketed word it ends with, and empty when it has none", () => {
  expect(windowTagOf(FABLE_LAUNCH)).toBe("[1m]");
  expect(windowTagOf(" claude-opus-5-5[200k] ")).toBe("[200k]");
  expect(windowTagOf(FABLE)).toBe("");
  expect(windowTagOf("claude-[1m]-fable")).toBe("");
});

test("only a bracketed number of thousands or millions is a window tag, so no other bracket is cut off a name", () => {
  expect(windowTagOf("claude-opus-5-5[1M]")).toBe("[1M]");
  expect(windowTagOf("claude-opus-5-5[max]")).toBe("");
  expect(windowTagOf("claude-opus-5-5[1]")).toBe("");
  expect(windowTagOf("claude-opus-5-5[m]")).toBe("");
  expect(pickerFormOf("claude-opus-5-5[max]")).toBe("claude-opus-5-5[max]");
  expect(pickerFormOf(" claude-opus-5-5[200k] ")).toBe(OPUS);
});

test("an effort is one of Desktop's levels or it is none", () => {
  for (const level of ["low", "medium", "high", "xhigh", "max"]) {
    expect(isEffort(level)).toBe(true);
  }
  expect(isEffort("turbo")).toBe(false);
  expect(isEffort("HIGH")).toBe(false);
  expect(isEffort("")).toBe(false);
  expect(isEffort(undefined)).toBe(false);
});

test("an unknown model is refused with the picker's list in the words Desktop's own tool uses", () => {
  expect(unknownModelTextOf("x", ["a", "b"])).toBe('Unknown model "x". Available: "a", "b".');
});

test("an effort above the cap Desktop's settings give a model is lowered to the cap", () => {
  const args = desktopArgs({ model: FABLE_LAUNCH });

  expect(effortFor(args, CARBON, "max")).toBe(CARBON_MAX_EFFORT);
  expect(effortFor(args, CARBON, "xhigh")).toBe(CARBON_MAX_EFFORT);
  expect(effortFor(args, `${CARBON}[1m]`, "max")).toBe(CARBON_MAX_EFFORT);
});

test("an effort at or below the cap is left as asked, never raised", () => {
  const args = desktopArgs({ model: FABLE_LAUNCH });

  expect(effortFor(args, CARBON, "high")).toBe("high");
  expect(effortFor(args, CARBON, "low")).toBe("low");
});

test("a model with no cap, a launch with no settings and a level Desktop does not know keep the effort asked", () => {
  const args = desktopArgs({ model: FABLE_LAUNCH });
  const capped = JSON.stringify({ modelSettings: { [CARBON]: { maxEffortLevel: "ludicrous" } } });

  expect(effortFor(args, FABLE, "max")).toBe("max");
  expect(effortFor(["--effort=high"], CARBON, "max")).toBe("max");
  expect(effortFor(args, CARBON, "turbo")).toBe("turbo");
  expect(effortFor(["--settings", capped], CARBON, "max")).toBe("max");
  expect(effortFor(["--settings", "{broken"], CARBON, "max")).toBe("max");
});

test("the permission mode a launch started in is read in either spelling of its flag", () => {
  expect(permissionModeOfArgs(["--permission-mode", "plan"])).toBe("plan");
  expect(permissionModeOfArgs(["--permission-mode=bypassPermissions"])).toBe("bypassPermissions");
  expect(permissionModeOfArgs(desktopArgs({ model: FABLE_LAUNCH, mode: "acceptEdits" }))).toBe("acceptEdits");
  expect(permissionModeOfArgs(["--model", FABLE])).toBeUndefined();
});
