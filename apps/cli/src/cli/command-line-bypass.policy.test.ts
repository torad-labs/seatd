import { expect, test } from "bun:test";
import { parse } from "./_command-line-fixtures.ts";

test("bypassOnFirstLaunch takes exactly one positional session id, not a --session flag", () => {
  const name = "bypassOnFirstLaunch";
  const sessionId = "local_2c9c7404-6835-4311-8fff-b11ab2550f7c";
  expect(parse("--json", name, sessionId)).toMatchObject({
    kind: "run",
    options: { isJson: true },
    command: { name, sessionId },
  });
  const refusal = { kind: "usage", command: name };
  expect(parse(name)).toMatchObject({ ...refusal, reason: "missing <sessionId>" });
  expect(parse(name, sessionId, "extra")).toMatchObject({ ...refusal, reason: "unexpected argument extra" });
  expect(parse(name, "--session", sessionId)).toMatchObject({
    ...refusal,
    reason: "unknown option --session",
  });
});
