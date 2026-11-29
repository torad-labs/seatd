import { expect, test } from "bun:test";
import { commandOf, reasonOf } from "./_command-line-fixtures.ts";

const VERBS = ["declare", "start"] as const;
const PAIRS = [
  ["CLAUDE_CONFIG_DIR", "/config/head with spaces"],
  ["PATH", "/chosen/bin:/usr/bin"],
  ["HOME", "/chosen/home"],
  ["EMPTY", ""],
  ["UNICODE", "ééé\nééé"],
  ["TEXT", "$HOME;$(echo hi)=text"],
  ["__proto__", "literal"],
] as const;

test("declare and start carry repeated assignments literally, splitting only the first equals", () => {
  for (const verb of VERBS) {
    const args = PAIRS.flatMap(([key, value]) => ["--env", `${key}=${value}`]);
    expect(commandOf(verb, "builder", "--provider", "claude", ...args)).toMatchObject({
      request: { env: Object.fromEntries(PAIRS) },
    });
    expect(commandOf(verb, "builder", "--provider", "claude", "--env=EMPTY=")).toMatchObject({
      request: { env: Object.fromEntries([["EMPTY", ""]]) },
    });
  }
});

test("the last repeated --env name wins", () => {
  for (const verb of VERBS) {
    const command = commandOf(
      verb,
      "builder",
      "--provider",
      "claude",
      "--env",
      "ONLY=first",
      "--env",
      "ONLY=last",
    );
    if (command.name !== verb) {
      throw new Error("wrong command");
    }
    expect(command.request.env).toEqual(Object.fromEntries([["ONLY", "last"]]));
  }
});

test("the parser leaves omitted env unspecified, and arguments after -- belong to the provider", () => {
  for (const verb of VERBS) {
    const argv = [verb, "builder", "--provider", "claude"];
    const plain = commandOf(...argv);
    if (plain.name !== verb) {
      throw new Error("wrong command");
    }
    expect(plain.request).not.toHaveProperty("env");
    expect(commandOf(...argv, "--env", "ONLY=value", "--", "--env", "APP=argument")).toMatchObject({
      request: { env: Object.fromEntries([["ONLY", "value"]]), extraArgs: ["--env", "APP=argument"] },
    });
  }
});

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

test("declare --if-absent requests creation without changing ordinary declarations", () => {
  expect(
    commandOf("declare", "builder", "--provider", "claude", "--if-absent", "--env", "HEAD=selected"),
  ).toMatchObject({
    request: { ifAbsent: true, env: Object.fromEntries([["HEAD", "selected"]]) },
  });
  expect(reasonOf("declare", "builder", "--provider", "claude", "--if-absent=false")).toBe(
    "--if-absent takes no value",
  );
  expect(reasonOf("declare", "builder", "--provider", "claude", "--if-absent", "--if-absent")).toBe(
    "--if-absent was given twice",
  );
  expect(reasonOf("start", "builder", "--if-absent")).toBe("unknown option --if-absent");
});

test("start --attach carries explicit env without changing attachment", () => {
  expect(commandOf("start", "builder", "--env", "HEAD=claudex", "--attach")).toMatchObject({
    request: { env: Object.fromEntries([["HEAD", "claudex"]]) },
    attach: { isRawTransport: true, isSafeRender: false },
  });
  expect(reasonOf("list", "--env", "ONLY=value")).toBe("unknown option --env");
});
