import { describe, expect, test } from "bun:test";
import { commandOf, reasonOf } from "./_command-line-fixtures.ts";

const BY_REASON = "--by takes repo, work or group, two of them joined by a comma, or none";

describe("list --by", () => {
  test("groups by repository then work when not given, and by what it names, outermost first", () => {
    expect(commandOf("list")).toEqual({
      name: "list",
      levels: ["repo", "work"],
      kind: undefined,
      shouldExcludeEphemeral: false,
    });
    expect(commandOf("list", "--by", "work")).toEqual({
      name: "list",
      levels: ["work"],
      kind: undefined,
      shouldExcludeEphemeral: false,
    });
    expect(commandOf("list", "--by=group,repo")).toEqual({
      name: "list",
      levels: ["group", "repo"],
      kind: undefined,
      shouldExcludeEphemeral: false,
    });
    expect(commandOf("list", "--by", "none")).toEqual({
      name: "list",
      levels: [],
      kind: undefined,
      shouldExcludeEphemeral: false,
    });
  });

  test("refuses what names no grouping, a level twice, more than two, or none beside a level", () => {
    for (const by of ["folder", "repo,repo", "repo,work,group", "repo,", "none,repo"]) {
      expect(reasonOf("list", "--by", by)).toBe(BY_REASON);
    }
  });
});
