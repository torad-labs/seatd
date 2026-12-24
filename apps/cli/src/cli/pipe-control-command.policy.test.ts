import { expect, test } from "bun:test";
import { commandOf, reasonOf } from "./_command-line-fixtures.ts";

test("both spellings of a pipe setting select the seat and the trimmed value, and refuse none or a blank one", () => {
  for (const [spelling, name, key] of [
    ["set-model", "setModel", "model"],
    ["setModel", "setModel", "model"],
    ["set-effort", "setEffort", "effort"],
    ["setEffort", "setEffort", "effort"],
  ] as const) {
    const expected = { name, seat: "local_abc", [key]: "agent--model" };
    expect<unknown>(commandOf(spelling, "local_abc", "agent--model"), spelling).toEqual(expected);
    expect<unknown>(commandOf(spelling, "local_abc", "  agent--model "), spelling).toEqual(expected);
    expect(reasonOf(spelling, "eli"), spelling).toBe(`missing <${key}>`);
    expect(reasonOf(spelling, "eli", "   "), spelling).toBe(`${key} must not be empty`);
  }
});

test("answer takes either a nonempty annotated answer or a denial, never contradictory fields", () => {
  expect(
    commandOf(
      "answer",
      "eli",
      "--tool-use",
      "toolu_123",
      "--answers",
      '{"choice":"A"}',
      "--annotations",
      '{"choice":{"notes":"fast"}}',
    ),
  ).toEqual({
    name: "answer",
    seat: "eli",
    toolUseId: "toolu_123",
    answers: { choice: "A" },
    annotations: { choice: { notes: "fast" } },
  });

  expect(commandOf("answer", "eli", "--tool-use-id", "toolu_456", "--deny", "--message", "later")).toEqual({
    name: "answer",
    seat: "eli",
    toolUseId: "toolu_456",
    deny: true,
    message: "later",
  });
  for (const [flags, reason] of [
    [[], "--answers"],
    [["--answers", "{}"], "non-empty"],
    [["--answers", "not-json"], "--answers must be valid JSON"],
    [["--deny", "--annotations", '{"Q":{"notes":"n"}}'], "--annotations"],
    [["--answers", '{"Q":"A"}', "--message", "why"], "--deny"],
    [["--answers", '{"Q":"A"}', "--annotations", "null"], "--annotations"],
    [["--answers", "null"], "--answers"],
  ] as const) {
    expect(reasonOf("answer", "eli", ...flags), JSON.stringify(flags)).toContain(reason);
  }
  expect(reasonOf("answer", "eli", "--answers", '{"Q":"A"}', "--deny")).toBe(
    "--deny cannot be combined with --answers",
  );
  // Two mistakes at once: the tool id is judged first, then the answers, before any other flag.
  const badAnswers = ["--answers", "not-json", "--deny", "--annotations", "bad"];
  expect(reasonOf("answer", "eli", ...badAnswers)).toStartWith("--answers must be valid JSON:");
  const twoTools = ["--tool-use", "toolu_1", "--tool-use-id", "toolu_2"];
  expect(reasonOf("answer", "eli", ...twoTools, ...badAnswers)).toBe(
    "--tool-use and --tool-use-id cannot name different tool use ids",
  );
});
