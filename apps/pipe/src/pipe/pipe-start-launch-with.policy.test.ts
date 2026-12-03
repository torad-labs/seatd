import { expect, test } from "bun:test";
import {
  ASKER,
  CARBON,
  CARBON_MAX_EFFORT,
  desktopArgs,
  FABLE,
  FABLE_LAUNCH,
  NEON,
  NEON_LAUNCH,
  NOW_MS,
  OPUS,
  OPUS_TAGGED,
  TITLE,
} from "./_pipe-start-scene.ts";
import { modelOfArgs } from "./pipe-model-switch.policy.ts";
import type { StartIntent } from "./pipe-start-intent.policy.ts";
import { launchWith } from "./pipe-start-launch.policy.ts";
import { effortOfArgs } from "./pipe-start-model.policy.ts";

/*
 * What a launch's program starts by when an intent was left for it (32-pipe-seats.md section 2.1): Desktop's model
 * and effort are replaced by the ones asked only where the launch still has the asker's own, and the claim says what
 * the program started on.
 */

const SOON_MS = 1000;

function intentWith(more: Partial<StartIntent> = {}): StartIntent {
  return {
    asker: ASKER,
    family: [ASKER],
    askerModel: FABLE,
    askerEffort: "high",
    canApply: true,
    title: TITLE,
    model: OPUS,
    effort: undefined,
    taskId: undefined,
    madeAtMs: NOW_MS,
    expiresAtMs: NOW_MS + SOON_MS,
    ...more,
  };
}

const CAN_APPLY_ARGS = desktopArgs({ model: FABLE_LAUNCH, effort: "high" });

test("a model Desktop left at the asker's own is replaced by the one asked", () => {
  const launch = launchWith(intentWith({ model: OPUS }), CAN_APPLY_ARGS);

  expect(modelOfArgs(launch.args)).toBe(OPUS);
  expect(launch.claim).toMatchObject({
    runsOn: OPUS,
    setModel: OPUS,
    insteadOf: FABLE,
    canApply: true,
    askedModel: OPUS,
  });
});

test("a model asked under a bare name is put in as the picker's id", () => {
  const launch = launchWith(intentWith({ model: "gem-4-neon" }), CAN_APPLY_ARGS);

  expect(modelOfArgs(launch.args)).toBe(NEON);
  expect(launch.claim.askedModel).toBe("gem-4-neon");
});

test("the window tag the model was asked with is kept, and one asked without a tag starts without one", () => {
  expect(modelOfArgs(launchWith(intentWith({ model: OPUS_TAGGED }), CAN_APPLY_ARGS).args)).toBe(OPUS_TAGGED);
  expect(modelOfArgs(launchWith(intentWith({ model: NEON_LAUNCH }), CAN_APPLY_ARGS).args)).toBe(NEON_LAUNCH);
  expect(modelOfArgs(launchWith(intentWith({ model: OPUS }), CAN_APPLY_ARGS).args)).toBe(OPUS);
});

test("a model Desktop picked that is not the asker's is left, for it is one a person chose", () => {
  const args = desktopArgs({ model: NEON_LAUNCH });
  const launch = launchWith(intentWith({ model: OPUS }), args);

  expect(launch.args).toEqual(args);
  expect(launch.claim).toMatchObject({ runsOn: NEON, setModel: undefined, insteadOf: undefined });
});

test("a launch already on the model asked is left as it is and says it runs on it", () => {
  const args = desktopArgs({ model: OPUS });
  const launch = launchWith(intentWith({ model: OPUS }), args);

  expect(launch.args).toEqual(args);
  expect(launch.claim).toMatchObject({ runsOn: OPUS, setModel: undefined });
});

test("a model the picker does not list is never put in place", () => {
  const launch = launchWith(intentWith({ model: "claude-invented-9" }), CAN_APPLY_ARGS);

  expect(launch.args).toEqual(CAN_APPLY_ARGS);
  expect(launch.claim.setModel).toBeUndefined();
  expect(launch.claim.askedModel).toBe("claude-invented-9");
});

test("a launch with no model of its own is given the one asked", () => {
  const launch = launchWith(intentWith({ model: OPUS }), ["--effort=high"]);

  expect(modelOfArgs(launch.args)).toBe(OPUS);
  expect(launch.claim).toMatchObject({ setModel: OPUS, insteadOf: undefined });
});

test("an effort Desktop left at the asker's own is replaced by the one asked", () => {
  const launch = launchWith(intentWith({ model: OPUS, effort: "low" }), CAN_APPLY_ARGS);

  expect(effortOfArgs(launch.args)).toBe("low");
  expect(launch.claim).toMatchObject({ setEffort: "low", askedEffort: "low" });
});

test("an effort asked above the cap on the model it starts on is put in at the cap", () => {
  const args = desktopArgs({ model: FABLE_LAUNCH, effort: "xhigh" });
  const launch = launchWith(intentWith({ model: CARBON, effort: "max", askerEffort: "xhigh" }), args);

  expect(modelOfArgs(launch.args)).toBe(CARBON);
  expect(effortOfArgs(launch.args)).toBe(CARBON_MAX_EFFORT);
  expect(launch.claim).toMatchObject({
    setEffort: CARBON_MAX_EFFORT,
    runsAt: CARBON_MAX_EFFORT,
    askedEffort: "max",
  });
});

test("an effort asked above the cap, where Desktop's own is already the cap, is left and the claim says where it runs", () => {
  const launch = launchWith(intentWith({ model: CARBON, effort: "max" }), CAN_APPLY_ARGS);

  expect(effortOfArgs(launch.args)).toBe(CARBON_MAX_EFFORT);
  expect(launch.claim).toMatchObject({ setEffort: undefined, runsAt: CARBON_MAX_EFFORT, askedEffort: "max" });
});

test("an effort Desktop chose that is not the asker's is left, for it is one a person picked", () => {
  const args = desktopArgs({ model: FABLE_LAUNCH, effort: "medium" });
  const launch = launchWith(intentWith({ model: OPUS, effort: "low" }), args);

  expect(effortOfArgs(launch.args)).toBe("medium");
  expect(launch.claim.setEffort).toBeUndefined();
  expect(modelOfArgs(launch.args)).toBe(OPUS);
});

test("an effort is put in on the model the launch already runs when no model was asked", () => {
  const launch = launchWith(intentWith({ model: undefined, effort: "low" }), CAN_APPLY_ARGS);

  expect(modelOfArgs(launch.args)).toBe(FABLE_LAUNCH);
  expect(effortOfArgs(launch.args)).toBe("low");
  expect(launch.claim).toMatchObject({ setModel: undefined, setEffort: "low" });
});

test("an effort already at the one asked is not put in again", () => {
  const launch = launchWith(intentWith({ model: undefined, effort: "high" }), CAN_APPLY_ARGS);

  expect(launch.args).toEqual(CAN_APPLY_ARGS);
  expect(launch.claim.setEffort).toBeUndefined();
});

test("an effort is not put in on a model another was picked over, since it was asked for the model asked", () => {
  const args = desktopArgs({ model: NEON_LAUNCH, effort: "high" });
  const launch = launchWith(intentWith({ model: OPUS, effort: "low" }), args);

  expect(launch.args).toEqual(args);
  expect(launch.claim).toMatchObject({ setModel: undefined, setEffort: undefined });
});

test("nothing is changed when the intent may not be applied, and the claim says so with what was asked", () => {
  const launch = launchWith(intentWith({ canApply: false, model: OPUS, effort: "low" }), CAN_APPLY_ARGS);

  expect(launch.args).toEqual(CAN_APPLY_ARGS);
  expect(launch.claim).toEqual({
    runsOn: FABLE,
    runsAt: "high",
    setModel: undefined,
    setEffort: undefined,
    insteadOf: undefined,
    canApply: false,
    askedModel: OPUS,
    askedEffort: "low",
  });
});

test("a claim says the effort the program started at, whether the launcher set it or Desktop did", () => {
  expect(launchWith(intentWith({ effort: "low" }), CAN_APPLY_ARGS).claim.runsAt).toBe("low");
  expect(launchWith(intentWith({ effort: undefined }), CAN_APPLY_ARGS).claim.runsAt).toBe("high");
  expect(launchWith(intentWith({ model: CARBON, effort: "max" }), CAN_APPLY_ARGS).claim.runsAt).toBe(
    CARBON_MAX_EFFORT,
  );
  expect(launchWith(intentWith(), ["--model", FABLE]).claim.runsAt).toBeUndefined();
});
