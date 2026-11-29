import { expect, test } from "bun:test";
import { parseScreenState, readScreenStateResult, SCREEN_STATES } from "./verb-screen-state.ts";

test("screenState accepts exactly one evidence source and preserves raw supplied frame text", () => {
  const frame = "\u001b[2mx\u001b[0m\n";
  expect(parseScreenState({ provider: "codex", frame })).toEqual({
    ok: true,
    value: { provider: "codex", frame },
  });
  expect(parseScreenState({ seat: "fixture" })).toEqual({ ok: true, value: { seat: "fixture" } });
  expect(parseScreenState({ provider: "codex", frame: "" }).ok).toBe(true);
  for (const args of [
    undefined,
    {},
    { seat: "fixture", provider: "codex", frame },
    { seat: "fixture", frame },
    { seat: 1 },
    { provider: "codex" },
    { provider: "codex", frame: 1 },
  ]) {
    expect(parseScreenState(args).ok).toBe(false);
  }
});

test("readers require result.state and fail closed on future state names", () => {
  for (const state of SCREEN_STATES) {
    expect(readScreenStateResult({ state, extra: "allowed" })).toEqual({ ok: true, value: { state } });
  }
  expect(readScreenStateResult({ state: "future-layout" })).toEqual({
    ok: true,
    value: { state: "unknown" },
  });
  for (const value of [null, "prompt", {}, { verdict: "prompt" }, { state: true }]) {
    expect(readScreenStateResult(value).ok).toBe(false);
  }
});
