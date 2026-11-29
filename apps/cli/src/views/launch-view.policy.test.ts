import { describe, expect, test } from "bun:test";
import { argvText, requesterText } from "./launch-view.policy.ts";

describe("what a seat runs, as a person reads it", () => {
  test("each argument as a shell would take it back, on one line", () => {
    expect(
      argvText({
        argv: ["/usr/bin/claude", "--print", "it's done", "line one\nline two", "--model=opus"],
        isArgvCut: false,
      }),
    ).toBe("/usr/bin/claude --print 'it'\\''s done' $'line one\\nline two' --model=opus");
  });

  test("an argv the daemon cut says so, and a launch with no process yet says that", () => {
    expect(argvText({ argv: ["/bin/claude", "--print", "long…"], isArgvCut: true })).toBe(
      "/bin/claude --print 'long…' [cut]",
    );
    expect(argvText({ argv: undefined, isArgvCut: false })).toBe("not started yet");
  });

  test("who started it: the host, a role, or the seat whose token asked", () => {
    expect(requesterText("host")).toBe("host");
    expect(requesterText("gym")).toBe("role gym");
    expect(requesterText("seat:campaign-lead")).toBe("seat campaign-lead");
    expect(requesterText(undefined)).toBe("unknown");
  });
});
