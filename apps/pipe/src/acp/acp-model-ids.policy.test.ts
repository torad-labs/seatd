import { expect, test } from "bun:test";
import { briefModelIdsOf, desktopModelIdsOf } from "./acp-model-ids.policy.ts";

/*
 * The model ids a session puts in front of its agent come from Desktop's own `--managed-settings`; these protect
 * that they are read as Desktop passed them, that the gateway is only the second source, and that having none is
 * said with its reason.
 */

const SETTINGS = JSON.stringify({
  availableModels: [
    "claude-fable-5-2",
    "claude-opus-5-5",
    "claude-antigravity--gemini-4-neon",
    "claude-opus-5-5",
  ],
  enforceAvailableModels: true,
});

test("Desktop's availableModels are read from --managed-settings in either flag form, once each", () => {
  const ids = ["claude-fable-5-2", "claude-opus-5-5", "claude-antigravity--gemini-4-neon"];
  expect(desktopModelIdsOf(["--model", "x", "--managed-settings", SETTINGS, "--verbose"])).toEqual(ids);
  expect(desktopModelIdsOf([`--managed-settings=${SETTINGS}`])).toEqual(ids);
});

test("settings without a list give no ids, and every id Desktop lists is kept as written", () => {
  expect(desktopModelIdsOf([])).toEqual([]);
  expect(desktopModelIdsOf(["--managed-settings", "{ not json"])).toEqual([]);
  expect(desktopModelIdsOf(["--managed-settings", '{"availableModels": "claude-opus-5-5"}'])).toEqual([]);
  expect(
    desktopModelIdsOf([
      "--managed-settings",
      '{"availableModels": ["claude-opus-5-5", "Opus 5.5 (1M context)", 7]}',
    ]),
  ).toEqual(["claude-opus-5-5", "Opus 5.5 (1M context)"]);
});

test("Desktop's ids come first, the gateway's only without them, and neither is said with the reason", () => {
  const gateway = { kind: "ids", ids: ["claude-sonnet-5-5"] } as const;
  expect(briefModelIdsOf(["claude-opus-5-5"], gateway)).toEqual({
    kind: "desktop",
    ids: ["claude-opus-5-5"],
  });
  expect(briefModelIdsOf([], gateway)).toEqual({ kind: "gateway", ids: ["claude-sonnet-5-5"] });
  expect(briefModelIdsOf([], { kind: "none", reason: "the gateway answered HTTP 400" })).toEqual({
    kind: "none",
    reason: "Claude Desktop passed none, and the gateway answered HTTP 400.",
  });
});
