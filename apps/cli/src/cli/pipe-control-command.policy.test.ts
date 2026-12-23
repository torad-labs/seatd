import { describe, expect, test } from "bun:test";
import { commandOf, reasonOf } from "./_command-line-fixtures.ts";

describe("set-model / setModel CLI parsing", () => {
  test("either spelling trims the model but refuses missing or blank input", () => {
    const expected = { name: "setModel", seat: "eli", model: "agent--model" } as const;
    expect(commandOf("set-model", "eli", "  agent--model ")).toEqual(expected);
    expect(commandOf("setModel", "eli", "agent--model")).toEqual(expected);
    expect(reasonOf("set-model", "eli")).toBe("missing <model>");
    expect(reasonOf("set-model", "eli", "   ")).toBe("model must not be empty");
  });
});

describe("answer CLI parsing", () => {
  test("requires a nonempty answer map or an explicit denial", () => {
    expect(reasonOf("answer", "eli")).toContain("--answers");
    expect(reasonOf("answer", "eli", "--answers", "null")).toContain("--answers");
    expect(reasonOf("answer", "eli", "--answers", "{}")).toContain("non-empty");
    expect(reasonOf("answer", "eli", "--answers", "not-json", "--deny", "--annotations", "bad")).toStartWith(
      "--answers must be valid JSON:",
    );
    expect(
      reasonOf(
        "answer",
        "eli",
        "--tool-use",
        "toolu_1",
        "--tool-use-id",
        "toolu_2",
        "--deny",
        "--answers",
        "bad",
      ),
    ).toBe("--tool-use and --tool-use-id cannot name different tool use ids");
  });

  test("refuses flags the answer would silently drop: a denial's annotations, an allow's message, null", () => {
    expect(reasonOf("answer", "eli", "--deny", "--annotations", '{"Q":{"notes":"n"}}')).toContain(
      "--annotations",
    );
    expect(reasonOf("answer", "eli", "--answers", '{"Q":"A"}', "--message", "why")).toContain("--deny");
    expect(reasonOf("answer", "eli", "--answers", '{"Q":"A"}', "--annotations", "null")).toContain(
      "--annotations",
    );
    expect(reasonOf("answer", "eli", "--answers", '{"Q":"A"}', "--deny")).toBe(
      "--deny cannot be combined with --answers",
    );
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
