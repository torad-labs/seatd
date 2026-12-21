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
  test("is auto when the line does not give it", () => {
    expect(takenOf(["status", "a"]).color).toBe("auto");
  });

  test("is read before or after the command, as --color <when> or --color=<when>, and leaves the rest", () => {
    const before = takenOf(["--color", "never", "status", "a"]);
    expect(before.color).toBe("never");
    expect(before.rest).toEqual(["status", "a"]);
    const after = takenOf(["status", "a", "--color=always"]);
    expect(after.color).toBe("always");
    expect(after.rest).toEqual(["status", "a"]);
  });

  test("--no-color is --color never, and the last color choice wins", () => {
    expect(takenOf(["status", "a", "--no-color"])).toEqual(takenOf(["status", "a", "--color", "never"]));
    expect(takenOf(["--color=always", "status", "a", "--no-color"]).color).toBe("never");
    expect(takenOf(["--no-color", "status", "a", "--color=always"]).color).toBe("always");
  });

  test("fails without one of auto, always or never, and takes nothing that follows", () => {
    const missing = takenOf(["status", "--color"]);
    expect(missing.failure).toBe("--color needs auto, always or never");
    const wrong = takenOf(["--color", "blue", "status"]);
    expect(wrong.failure).toBe("--color needs auto, always or never");
    expect(wrong.rest).toEqual(["blue", "status"]);
  });
});
