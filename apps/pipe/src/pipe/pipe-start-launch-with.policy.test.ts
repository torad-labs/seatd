import { expect, test } from "bun:test";
import {
  ASKER,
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
test("only a card protects a person's model and effort choices from an explicit request", () => {
  for (const [picked, effort, fromCard, setModel, setEffort, insteadOf, runsOn] of [
    [FABLE_LAUNCH, "high", false, OPUS, "low", FABLE, OPUS],
    [FABLE_LAUNCH, "medium", false, OPUS, "low", FABLE, OPUS],
    [NEON_LAUNCH, "high", false, OPUS, "low", NEON, OPUS],
    [FABLE_LAUNCH, "high", true, OPUS, "low", FABLE, OPUS],
    [FABLE_LAUNCH, "medium", true, OPUS, undefined, FABLE, OPUS],
    [NEON_LAUNCH, "high", true, undefined, undefined, undefined, NEON],
  ] as const) {
    const before = `${picked} at ${effort}, card: ${fromCard}`;
    const intent = intentWith({ effort: "low", isFromCard: fromCard });
    const args = desktopArgs({ model: picked, effort });
    const launch = launchWith(intent, args);
    const runsAt = setEffort ?? effort;
    const expected = setModel ?? picked;
    expect(launch.args, before).toEqual(desktopArgs({ model: expected, effort: runsAt }));
    expect(modelOfArgs(launch.args), before).toBe(expected);
    expect(effortOfArgs(launch.args), before).toBe(runsAt);
    expect(launch.claim, before).toEqual({
      runsOn,
      setModel,
      insteadOf,
      canApply: true,
      askedModel: OPUS,
      setEffort,
      askedEffort: "low",
      runsAt,
      ...(expected === NEON_LAUNCH && { runsWindow: "[1m]" }),
    });
  }
});

test("a direct start puts the listed id with the requested window on argv and keeps the original ask", () => {
  for (const [model, launched, expected, insteadOf] of [
    [OPUS, FABLE_LAUNCH, OPUS, FABLE],
    [NEON_LAUNCH, FABLE_LAUNCH, NEON_LAUNCH, FABLE],
    [OPUS_TAGGED, FABLE_LAUNCH, OPUS_TAGGED, FABLE],
    ["claude-opus-5-5-20261001[1m]", FABLE_LAUNCH, OPUS_TAGGED, FABLE],
    [`${OPUS}[1M]`, OPUS, OPUS_TAGGED, OPUS],
    [WINDOW_200K, OPUS_TAGGED, WINDOW_200K, OPUS],
  ] as const) {
    const launch = launchWith(intentWith({ model }), desktopArgs({ model: launched }));
    expect(modelOfArgs(launch.args), model).toBe(expected);
    expect(launch.claim, model).toMatchObject({
      askedModel: model,
      setModel: expected,
      runsAt: "high",
      insteadOf,
    });
  }
});

test("no implicit window change on the same model, and no override of a card's picked model", () => {
  const dated = "claude-opus-5-5-20261001";
  for (const [picked, model, runsOn, isFromCard] of [
    [OPUS, OPUS, OPUS, false],
    [OPUS_TAGGED, OPUS, OPUS, false],
    [OPUS_TAGGED, `${OPUS}[1M]`, OPUS, false],
    [NEON_LAUNCH, OPUS, NEON, true],
    [dated, OPUS, dated, true],
    [OPUS_TAGGED, OPUS, OPUS, true],
    [OPUS_TAGGED, WINDOW_200K, OPUS, true],
    [OPUS, OPUS_TAGGED, OPUS, true],
  ] as const) {
    const args = desktopArgs({ model: picked });
    const launch = launchWith(intentWith({ model, isFromCard }), args);
    const change = `${picked} to ${model}, card: ${isFromCard}`;
    expect(launch.args, change).toEqual(args);
    expect(launch.claim, change).toMatchObject({
      runsOn,
      askedModel: model,
      setModel: undefined,
      setEffort: undefined,
      insteadOf: undefined,
      runsAt: "high",
    });
  }
});

test("without a listed target neither model nor effort can change, and the claim distinguishes permission", () => {
  for (const [args, model, runsAt, canApply] of [
    ...["gem-4-neon", "opus", "Claude-Opus-5-5", "claude-invented-9"].map(
      (id) => [CAN_APPLY_ARGS, id, "high", true] as const,
    ),
    [["--model", FABLE, "--effort=high"], OPUS, "high", true],
    [["--model", FABLE], OPUS, undefined, true],
    [CAN_APPLY_ARGS, OPUS, "high", false],
  ] as const) {
    const label = `${model} with ${args.join(" ")}`;
    const launch = launchWith(intentWith({ model, canApply, effort: "low" }), args);
    expect(launch.args, label).toEqual(args);
    expect(launch.claim, label).toEqual({
      runsOn: FABLE,
      ...(args === CAN_APPLY_ARGS && { runsWindow: "[1m]" }),
      runsAt,
      canApply,
      setModel: undefined,
      setEffort: undefined,
      insteadOf: undefined,
      askedModel: model,
      askedEffort: "low",
    });
  }
});

test("an effort that is not one of Desktop's levels is never put on a launch", () => {
  const launch = launchWith(intentWith({ model: OPUS, effort: "turbo" }), CAN_APPLY_ARGS);

  expect(effortOfArgs(launch.args)).toBe("high");
  expect(launch.claim).toMatchObject({ setEffort: undefined, askedEffort: "turbo", setModel: OPUS });
});

test("effort alone follows the caller, never a different card pick, and is idempotent", () => {
  for (const isFromCard of [false, true]) {
    const intent = intentWith({ model: undefined, effort: "low", isFromCard });
    const launch = launchWith(intent, CAN_APPLY_ARGS);
    expect(launch.args).toEqual(desktopArgs({ model: FABLE_LAUNCH, effort: "low" }));
    expect(modelOfArgs(launch.args)).toBe(FABLE_LAUNCH);
    expect(effortOfArgs(launch.args)).toBe("low");
    expect(launch.claim).toMatchObject({ setModel: undefined, setEffort: "low" });
    const again = launchWith(intent, launch.args);
    expect(again.args).toEqual(launch.args);
    expect(again.claim.setEffort).toBeUndefined();
  }
  const args = desktopArgs({ model: NEON_LAUNCH });
  const picked = launchWith(cardWith({ model: undefined, effort: "low" }), args);
  expect(picked.args).toEqual(args);
  expect(picked.claim).toMatchObject({ setModel: undefined, setEffort: undefined, runsAt: "high" });
});
