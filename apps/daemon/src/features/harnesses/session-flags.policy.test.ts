import { describe, expect, test } from "bun:test";
import { type SessionFlags, sessionsFromFlags } from "./session-flags.policy.ts";

const PIN = "00000000-0000-4000-8000-000000000001";

/** A harness that pins with `--session`, resumes with `--resume`, and continues with `--continue`. */
const QUILL: SessionFlags = {
  pin: ["--session", "{session}"],
  idFlags: ["--session", "--resume"],
  switches: ["--continue"],
  resume: ["--resume", "{session}"],
  continueArgs: ["--continue"],
  isRunningSessionAsked: false,
};
const sessions = sessionsFromFlags(QUILL);

describe("a resume of a harness described by exact flags", () => {
  test("drops every session choice, with its value, and keeps the rest in order", () => {
    const declared = [
      "--verbose",
      "--session",
      PIN,
      "--resume=old",
      "--continue",
      "prompt",
      "--model",
      "big",
    ];
    const before = [...declared];
    expect(sessions.declaredSession(declared)).toBe(PIN);
    expect(sessions.sessionOfLaunch(declared)).toBeUndefined();
    expect(sessions.argsKeptOnResume(declared)).toEqual(["--verbose", "prompt", "--model", "big"]);
    expect(declared).toEqual(before);
  });

  test("a missing id is not the next flag, and the flag stays on resume", () => {
    const args = ["--resume", "--verbose"];
    expect(sessions.argsKeptOnResume(args)).toEqual(["--verbose"]);
    expect(sessions.sessionOfLaunch(args)).toBeUndefined();
  });

  test("fresh starts respect both inline and separate id choices without adding a pin", () => {
    const inline = ["--resume=abc"];
    const separate = ["--session", "one", "--verbose"];
    const ambiguous = ["--continue", ...separate, "--resume=two"];
    expect(sessions.declaredSession(ambiguous)).toBe("one");
    expect(sessions.sessionOfLaunch(ambiguous)).toBeUndefined();
    expect(sessions.freshStart(inline, () => PIN)).toEqual({ extraArgs: inline, runningSessionId: "abc" });
    expect(sessions.sessionOfLaunch(inline)).toBe("abc");
    expect(sessions.freshStart(separate, () => PIN)).toEqual({
      extraArgs: separate,
      runningSessionId: "one",
    });
    expect(sessions.sessionOfLaunch(separate)).toBe("one");
  });
});

describe("declared args with operands after a --", () => {
  const operands = ["--", "--resume", "is a prompt"];

  test("a pin goes before the operands, which choose no session and stay on resume", () => {
    const declared = ["--verbose", ...operands];
    const fresh = sessions.freshStart(declared, () => PIN);
    expect(fresh).toEqual({
      extraArgs: ["--verbose", "--session", PIN, ...operands],
      runningSessionId: PIN,
    });
    expect(sessions.sessionOfLaunch(fresh.extraArgs)).toBe(PIN);
    expect(sessions.declaredSession(declared)).toBeUndefined();
    expect(sessions.sessionOfLaunch(declared)).toBeUndefined();
    expect(sessions.argsKeptOnResume(fresh.extraArgs)).toEqual(declared);
  });
});

describe("the session a launch reads from a template whose id sits inside an argument", () => {
  test("a template's id may sit inside an argument, between the template's own text", () => {
    const wrapped = sessionsFromFlags({
      ...QUILL,
      idFlags: [],
      switches: [],
      resume: ["resume", "id:{session}."],
    });
    expect(wrapped.sessionOfLaunch(["--verbose", "resume", "id:abc."])).toBe("abc");
    expect(wrapped.sessionOfLaunch(["resume", "id:."])).toBeUndefined();
    expect(wrapped.sessionOfLaunch(["resume", "abc"])).toBeUndefined();
  });
});

describe("the session a launch made from a template reads back", () => {
  test("a launch made from any template reads back the session it was made with", () => {
    const templates: readonly (readonly string[])[] = [
      ["resume", "id:{session}:{session}"],
      ["{session}{session}"],
      ["{session}", "again:{session}"],
      ["--on={session}", "--log", "/var/{session}.log"],
    ];
    for (const template of templates) {
      const configured = sessionsFromFlags({
        ...QUILL,
        idFlags: [],
        switches: [],
        resume: template,
        pin: template,
      });
      const resumed = configured.resume?.("abc-1");
      const fresh = configured.freshStart(["--verbose"], () => "def-2");
      if (resumed?.ok !== true) {
        throw new Error("the template did not resume");
      }
      expect(configured.sessionOfLaunch(["--verbose", ...resumed.value])).toBe("abc-1");
      expect(configured.sessionOfLaunch(fresh.extraArgs)).toBe("def-2");
      // A mismatch in either occurrence must not silently choose the other.
      const joined = resumed.value.join("\u0000");
      const firstOnly = joined.replace("abc-1", "xyz-2").split("\u0000");
      expect(configured.sessionOfLaunch(firstOnly)).toBeUndefined();
    }
  });
});
