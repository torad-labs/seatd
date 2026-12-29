import { describe, expect, test } from "bun:test";
import { takeGlobalOptions } from "./global-options.policy.ts";

test("a client that parses its own options keeps every word after its command", () => {
  const args = ["workflow", "resolve", "demo", "--help", "--root", "--json"];
  const taken = takeGlobalOptions(["--root", "workflow", ...args], {
    isAtArgvEnd: false,
    shouldStopAtCommand: true,
  });
  expect(taken).toMatchObject({ root: "workflow", isHelp: false, isJson: false, rest: args });
});

describe("--color", () => {
  test("--no-color is --color never, and the last color choice wins", () => {
    const rest = ["status", "a"];
    expect(takeGlobalOptions(rest)).toMatchObject({ rest, color: "auto" });
    expect(takeGlobalOptions([...rest, "--no-color"])).toEqual(
      takeGlobalOptions(["--color", "never", ...rest]),
    );
    expect(takeGlobalOptions(["--color=always", ...rest, "--no-color"])).toMatchObject({
      rest,
      color: "never",
    });
    expect(takeGlobalOptions(["--no-color", ...rest, "--color=always"])).toMatchObject({
      rest,
      color: "always",
    });
  });

  test("fails without one of auto, always or never, and takes nothing that follows", () => {
    const missing = takeGlobalOptions(["status", "--color"]);
    expect(missing.failure).toBe("--color needs auto, always or never");
    const wrong = takeGlobalOptions(["--color", "blue", "status"]);
    expect(wrong.failure).toBe("--color needs auto, always or never");
    expect(wrong.rest).toEqual(["blue", "status"]);
  });
});
