import { expect, test } from "bun:test";
import { reasonOf } from "./_command-line-fixtures.ts";

const VERBS = ["declare", "start"] as const;

test("malformed assignments fail without repeating values, and other duplicate flags still fail", () => {
  for (const verb of VERBS) {
    const argv = [verb, "builder", "--provider", "claude"];
    for (const assignment of ["PRIVATE", "=private", "1A=private", "A-A=private", "A=private\0"]) {
      const reason = reasonOf(...argv, "--env", assignment);
      expect(reason).toContain("--env");
      expect(reason.toLowerCase()).not.toContain("private");
    }
    expect(reasonOf(...argv, "--env")).toBe("--env needs a value");
    expect(reasonOf(...argv, "--env=")).toBe("--env needs a value");
    expect(reasonOf(...argv, "--model", "one", "--model", "two")).toBe("--model was given twice");
  }
});

test("only declare accepts --if-absent, once and without a value", () => {
  expect(reasonOf("declare", "builder", "--provider", "claude", "--if-absent=false")).toBe(
    "--if-absent takes no value",
  );
  expect(reasonOf("declare", "builder", "--provider", "claude", "--if-absent", "--if-absent")).toBe(
    "--if-absent was given twice",
  );
  expect(reasonOf("start", "builder", "--if-absent")).toBe("unknown option --if-absent");
  expect(reasonOf("list", "--env", "ONLY=value")).toBe("unknown option --env");
});
