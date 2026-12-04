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
 * What a launch's program starts by when an intent was left for it (32-pipe-seats.md section 2.1): a direct start
 * gets the model asked whatever Desktop launched, a card's session only has Desktop's own fallback replaced, and
 * nothing is put that the launch's own picker or Desktop's levels do not hold.
 */

const SOON_MS = 1000;
const WINDOW_200K = "claude-opus-5-5[200k]";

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
    isFromCard: false,
    madeAtMs: NOW_MS,
    expiresAtMs: NOW_MS + SOON_MS,
    ...more,
  };
}

/** What a proposal card's session asks: the same, from a card. */
function cardWith(more: Partial<StartIntent> = {}): StartIntent {
  return intentWith({ isFromCard: true, ...more });
}

const CAN_APPLY_ARGS = desktopArgs({ model: FABLE_LAUNCH, effort: "high" });

test("a direct start's model Desktop left at the asker's own is replaced by the one asked", () => {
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

test("a direct start gets the model asked even when Desktop launched another model than the asker's", () => {
  const launch = launchWith(intentWith({ model: OPUS }), desktopArgs({ model: NEON_LAUNCH }));

  expect(modelOfArgs(launch.args)).toBe(OPUS);
  expect(launch.claim).toMatchObject({ runsOn: OPUS, setModel: OPUS, insteadOf: NEON });
});

test("a model asked as a listed id with a date after it is put in as the listed id, with the tag asked", () => {
  const launch = launchWith(intentWith({ model: "claude-opus-5-5-20261001[1m]" }), CAN_APPLY_ARGS);

  expect(modelOfArgs(launch.args)).toBe(OPUS_TAGGED);
  expect(launch.claim.askedModel).toBe("claude-opus-5-5-20261001[1m]");
});

test("a model asked under any name but the one the picker lists is never put in place", () => {
  for (const model of ["gem-4-neon", "opus", "Claude-Opus-5-5"]) {
    const launch = launchWith(intentWith({ model }), CAN_APPLY_ARGS);

    expect(launch.args).toEqual(CAN_APPLY_ARGS);
    expect(launch.claim.setModel).toBeUndefined();
    expect(launch.claim.askedModel).toBe(model);
  }
});

test("a model asked with a window tag is put in with that tag", () => {
  expect(modelOfArgs(launchWith(intentWith({ model: OPUS_TAGGED }), CAN_APPLY_ARGS).args)).toBe(OPUS_TAGGED);
  expect(modelOfArgs(launchWith(intentWith({ model: NEON_LAUNCH }), CAN_APPLY_ARGS).args)).toBe(NEON_LAUNCH);
  expect(modelOfArgs(launchWith(intentWith({ model: OPUS }), CAN_APPLY_ARGS).args)).toBe(OPUS);
});

test("a launch already on the model asked is left as it is and says it runs on it", () => {
  const args = desktopArgs({ model: OPUS });
  const launch = launchWith(intentWith({ model: OPUS }), args);

  expect(launch.args).toEqual(args);
  expect(launch.claim).toMatchObject({ runsOn: OPUS, setModel: undefined });
});

test("a model asked without a window tag keeps the window Desktop launched it with", () => {
  const args = desktopArgs({ model: OPUS_TAGGED });
  const launch = launchWith(intentWith({ model: OPUS }), args);

  expect(launch.args).toEqual(args);
  expect(launch.claim).toMatchObject({ runsOn: OPUS, setModel: undefined });
});

test("a window tag asked for the model Desktop already launched is put on it", () => {
  const launch = launchWith(intentWith({ model: WINDOW_200K }), desktopArgs({ model: OPUS_TAGGED }));

  expect(modelOfArgs(launch.args)).toBe(WINDOW_200K);
  expect(launch.claim).toMatchObject({ setModel: WINDOW_200K, insteadOf: OPUS });
});

test("an uppercase window tag on a listed model is lower-cased and never rewrites a matching launch", () => {
  const tagged = desktopArgs({ model: OPUS_TAGGED });
  expect(launchWith(intentWith({ model: `${OPUS}[1M]` }), tagged).args).toEqual(tagged);

  const upgraded = launchWith(intentWith({ model: `${OPUS}[1M]` }), desktopArgs({ model: OPUS }));
  expect(modelOfArgs(upgraded.args)).toBe(OPUS_TAGGED);
});

test("a model the launch's own picker does not list is never put in place", () => {
  const launch = launchWith(intentWith({ model: "claude-invented-9" }), CAN_APPLY_ARGS);

  expect(launch.args).toEqual(CAN_APPLY_ARGS);
  expect(launch.claim.setModel).toBeUndefined();
  expect(launch.claim.askedModel).toBe("claude-invented-9");
});

test("a launch with no picker list changes nothing, for the model asked cannot be checked", () => {
  const args = ["--model", FABLE, "--effort=high"];
  const launch = launchWith(intentWith({ model: OPUS, effort: "low" }), args);

  expect(launch.args).toEqual(args);
  expect(launch.claim).toMatchObject({ setModel: undefined, setEffort: undefined, askedModel: OPUS });
});

test("an effort Desktop left at the asker's own is replaced by the one asked", () => {
  const launch = launchWith(intentWith({ model: OPUS, effort: "low" }), CAN_APPLY_ARGS);

  expect(effortOfArgs(launch.args)).toBe("low");
  expect(launch.claim).toMatchObject({ setEffort: "low", askedEffort: "low" });
});

test("an effort that is not one of Desktop's levels is never put on a launch", () => {
  const launch = launchWith(intentWith({ model: OPUS, effort: "turbo" }), CAN_APPLY_ARGS);

  expect(effortOfArgs(launch.args)).toBe("high");
  expect(launch.claim).toMatchObject({ setEffort: undefined, askedEffort: "turbo", setModel: OPUS });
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

test("a direct start's effort is put in even where Desktop's was not the asker's", () => {
  const args = desktopArgs({ model: FABLE_LAUNCH, effort: "medium" });
  const launch = launchWith(intentWith({ model: OPUS, effort: "low" }), args);

  expect(effortOfArgs(launch.args)).toBe("low");
  expect(launch.claim.setEffort).toBe("low");
});

test("an effort is put in on the caller's own model when no model was asked", () => {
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

test("an effort is not put on a model the launcher could not put in place, since it was asked for the model asked", () => {
  const launch = launchWith(intentWith({ model: "claude-invented-9", effort: "low" }), CAN_APPLY_ARGS);

  expect(launch.args).toEqual(CAN_APPLY_ARGS);
  expect(launch.claim).toMatchObject({ setModel: undefined, setEffort: undefined });
});

test("nothing is changed when the intent may not be applied, and the claim says so with what was asked", () => {
  const launch = launchWith(intentWith({ canApply: false, model: OPUS, effort: "low" }), CAN_APPLY_ARGS);

  expect(launch.args).toEqual(CAN_APPLY_ARGS);
  expect(launch.claim).toEqual({
    runsOn: FABLE,
    runsWindow: "[1m]",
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

test("a card's session has Desktop's fallback, the caller's own model, replaced by the one asked", () => {
  const launch = launchWith(cardWith({ model: OPUS }), CAN_APPLY_ARGS);

  expect(modelOfArgs(launch.args)).toBe(OPUS);
  expect(launch.claim).toMatchObject({ setModel: OPUS, insteadOf: FABLE });
});

test("a card's session keeps a model a person picked on the card, which is not the caller's", () => {
  const args = desktopArgs({ model: NEON_LAUNCH });
  const launch = launchWith(cardWith({ model: OPUS }), args);

  expect(launch.args).toEqual(args);
  expect(launch.claim).toMatchObject({ runsOn: NEON, setModel: undefined, insteadOf: undefined });
});

test("a card's session keeps a dated form of the asked model a person picked on the card", () => {
  const dated = "claude-opus-5-5-20261001";
  const args = desktopArgs({ model: dated });
  const launch = launchWith(cardWith({ model: OPUS }), args);

  expect(launch.args).toEqual(args);
  expect(launch.claim).toMatchObject({ runsOn: dated, setModel: undefined, insteadOf: undefined });
});

test("a card's session never has its window changed, tagged or not", () => {
  const tagged = desktopArgs({ model: OPUS_TAGGED });
  const bare = desktopArgs({ model: OPUS });

  expect(launchWith(cardWith({ model: OPUS }), tagged).args).toEqual(tagged);
  expect(launchWith(cardWith({ model: WINDOW_200K }), tagged).args).toEqual(tagged);
  expect(launchWith(cardWith({ model: OPUS_TAGGED }), bare).args).toEqual(bare);
});

test("a card's session keeps an effort that differs from the caller's, for a person picked it", () => {
  const args = desktopArgs({ model: FABLE_LAUNCH, effort: "medium" });
  const launch = launchWith(cardWith({ model: OPUS, effort: "low" }), args);

  expect(modelOfArgs(launch.args)).toBe(OPUS);
  expect(effortOfArgs(launch.args)).toBe("medium");
  expect(launch.claim.setEffort).toBeUndefined();
});

test("a card's session has the caller's own effort replaced by the one asked", () => {
  const launch = launchWith(cardWith({ model: OPUS, effort: "low" }), CAN_APPLY_ARGS);

  expect(effortOfArgs(launch.args)).toBe("low");
  expect(launch.claim.setEffort).toBe("low");
});

test("a card's effort alone is put in only while the session is on the caller's own model", () => {
  const onCallers = launchWith(cardWith({ model: undefined, effort: "low" }), CAN_APPLY_ARGS);
  const picked = launchWith(
    cardWith({ model: undefined, effort: "low" }),
    desktopArgs({ model: NEON_LAUNCH }),
  );

  expect(effortOfArgs(onCallers.args)).toBe("low");
  expect(effortOfArgs(picked.args)).toBe("high");
  expect(picked.claim.setEffort).toBeUndefined();
});

test("an effort is not put in on a card's model another was picked over", () => {
  const args = desktopArgs({ model: NEON_LAUNCH, effort: "high" });
  const launch = launchWith(cardWith({ model: OPUS, effort: "low" }), args);

  expect(launch.args).toEqual(args);
  expect(launch.claim).toMatchObject({ setModel: undefined, setEffort: undefined });
});
