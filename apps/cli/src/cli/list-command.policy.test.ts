import { expect, test } from "bun:test";
import { commandOf, reasonOf } from "./_command-line-fixtures.ts";

const BY_REASON = "--by takes repo, work or group, two of them joined by a comma, or none";

test("list defaults to repo then work; only distinct levels or none can override the order", () => {
  const defaults = { name: "list", kind: undefined, shouldExcludeEphemeral: false } as const;
  expect(commandOf("list")).toStrictEqual({ ...defaults, levels: ["repo", "work"] });
  expect(commandOf("list", "--by", "none")).toStrictEqual({ ...defaults, levels: [] });
  expect(commandOf("list", "--by", "work")).toStrictEqual({ ...defaults, levels: ["work"] });
  expect(commandOf("list", "--by=group,repo")).toStrictEqual({ ...defaults, levels: ["group", "repo"] });
  for (const by of ["folder", "repo,repo", "repo,work,group", "repo,", "none,repo"]) {
    expect(reasonOf("list", "--by", by), by).toBe(BY_REASON);
  }
});
