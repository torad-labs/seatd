import { describe, expect, test } from "bun:test";
import { commandOf, reasonOf } from "./_command-line-fixtures.ts";

describe("set-model / setModel CLI parsing", () => {
  test("parses canonical set-model and camelCase setModel alias", () => {
    expect(commandOf("set-model", "eli", "claude-antigravity--gem-4-carbon")).toEqual({
      name: "setModel",
      seat: "eli",
      model: "claude-antigravity--gem-4-carbon",
    });
    expect(commandOf("setModel", "local_abc", "claude-opus-4-6")).toEqual({
      name: "setModel",
      seat: "local_abc",
      model: "claude-opus-4-6",
    });
  });

  test("refuses missing or blank model", () => {
    expect(reasonOf("set-model", "eli")).toContain("model");
    expect(reasonOf("set-model", "eli", "   ")).toContain("model");
  });
});

describe("answer CLI parsing", () => {
  test("parses --tool-use, --tool-use-id, --answers, --annotations, and --deny", () => {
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
  });

  test("refuses missing answers/deny, conflicting flags, and invalid JSON", () => {
    expect(reasonOf("answer", "eli")).toContain("--answers");
    expect(reasonOf("answer", "eli", "--answers", '{"Q":"A"}', "--deny")).toContain("--deny");
    expect(reasonOf("answer", "eli", "--answers", "{}")).toContain("non-empty");
    expect(reasonOf("answer", "eli", "--answers", "not-json")).toContain("JSON");
    expect(
      reasonOf("answer", "eli", "--tool-use", "toolu_1", "--tool-use-id", "toolu_2", "--deny"),
    ).toContain("--tool-use");
  });

  test("refuses flags the answer would silently drop: a denial's annotations, an allow's message, null", () => {
    expect(reasonOf("answer", "eli", "--deny", "--annotations", '{"Q":{"notes":"n"}}')).toContain(
      "--annotations",
    );
    expect(reasonOf("answer", "eli", "--answers", '{"Q":"A"}', "--message", "why")).toContain("--deny");
    expect(reasonOf("answer", "eli", "--answers", '{"Q":"A"}', "--annotations", "null")).toContain(
      "--annotations",
    );
    expect(reasonOf("answer", "eli", "--answers", "null")).toContain("--answers");
  });
});

describe("set-effort / setEffort CLI parsing", () => {
  test("parses canonical set-effort and the camelCase alias, trimming the level", () => {
    expect(commandOf("set-effort", "eli", "high")).toEqual({
      name: "setEffort",
      seat: "eli",
      effort: "high",
    });
    expect(commandOf("setEffort", "local_abc", "  max  ")).toEqual({
      name: "setEffort",
      seat: "local_abc",
      effort: "max",
    });
  });

  test("refuses a missing or blank level", () => {
    expect(reasonOf("set-effort", "eli")).toContain("effort");
    expect(reasonOf("set-effort", "eli", "   ")).toContain("effort");
  });
});
