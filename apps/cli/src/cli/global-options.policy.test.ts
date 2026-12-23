import { describe, expect, test } from "bun:test";
import { takeGlobalOptions } from "./global-options.policy.ts";

/** What the general options of the line take, for a line whose command reads no message. */
function takenOf(words: readonly string[]): ReturnType<typeof takeGlobalOptions> {
  return takeGlobalOptions(words, () => undefined);
}

test("a client that parses its own options keeps every word after its command", () => {
  const args = ["workflow", "resolve", "demo", "--help", "--root", "--json"];
  const taken = takeGlobalOptions(["--root", "workflow", ...args], () => undefined, {
    isAtArgvEnd: false,
    shouldStopAtCommand: true,
  });
  expect(taken).toMatchObject({ root: "workflow", isHelp: false, isJson: false, rest: args });
});

describe("--color", () => {
  test("--no-color is --color never, and the last color choice wins", () => {
    const rest = ["status", "a"];
    expect(takenOf(rest)).toMatchObject({ rest, color: "auto" });
    expect(takenOf([...rest, "--no-color"])).toEqual(takenOf(["--color", "never", ...rest]));
    expect(takenOf(["--color=always", ...rest, "--no-color"])).toMatchObject({ rest, color: "never" });
    expect(takenOf(["--no-color", ...rest, "--color=always"])).toMatchObject({ rest, color: "always" });
  });

  test("fails without one of auto, always or never, and takes nothing that follows", () => {
    const missing = takenOf(["status", "--color"]);
    expect(missing.failure).toBe("--color needs auto, always or never");
    const wrong = takenOf(["--color", "blue", "status"]);
    expect(wrong.failure).toBe("--color needs auto, always or never");
    expect(wrong.rest).toEqual(["blue", "status"]);
  });
});
