import { expect, test } from "bun:test";
import { builtInProfileOf, parseConfiguredProfiles } from "./configured-profile.policy.ts";
import { pipeTurnLine, readPipeTurn } from "./pipe-turn.policy.ts";

test("Claude's turn line is Desktop's message line, one line whatever newlines the words hold", () => {
  const turn = builtInProfileOf("claude").pipeTurn;
  if (turn === undefined) {
    throw new Error("Claude's profile names no pipeTurn");
  }
  const line = pipeTurnLine(turn, 'two\nlines and a "quote"');
  expect(line.includes("\n")).toBe(false);
  expect(line).toBe(
    '{"type":"user","message":{"role":"user","content":"two\\nlines and a \\"quote\\""},"parent_tool_use_id":null,"priority":"next"}',
  );
});

test("a pipe turn must be an object with exactly one text slot", () => {
  for (const [why, raw] of [
    ["no place for the words", { type: "user" }],
    ["two places for the words", { a: "{text}", b: ["{text}"] }],
    ["not an object", ["{text}"]],
  ] as const) {
    expect(readPipeTurn(raw).ok, why).toBe(false);
  }
});

test("a launcher only meters native results with a declared usage contract, as Claude's shipped profile has", () => {
  expect(builtInProfileOf("claude").pipeUsage).toBe("turn");
  expect(builtInProfileOf("codex").pipeUsage).toBeUndefined();
  const inherited = parseConfiguredProfiles(JSON.stringify([{ provider: "claude", wakeText: null }]));
  expect(inherited).toMatchObject({ ok: true, value: [{ pipeUsage: "turn" }] });
  const profile = { provider: "quill", executable: "quill", pipeUsage: "turn" };
  const parsed = parseConfiguredProfiles(JSON.stringify([profile]));
  expect(parsed).toMatchObject({ ok: true, value: [{ pipeUsage: "turn" }] });
  const disabled = parseConfiguredProfiles(JSON.stringify([{ provider: "claude", pipeUsage: null }]));
  expect(disabled).toMatchObject({ ok: true, value: [{ pipeUsage: undefined }] });
  const invalid = parseConfiguredProfiles(JSON.stringify([{ ...profile, pipeUsage: "guess" }]));
  expect(invalid).toMatchObject({ ok: false, error: expect.stringContaining("pipeUsage") });
});
