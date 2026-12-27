import { describe, expect, test } from "bun:test";
import { CLAUDE_CODE_PROFILE } from "./claude-code.policy.ts";

const PIN = "00000000-0000-4000-8000-000000000001";

const sessions: typeof CLAUDE_CODE_PROFILE.sessions = CLAUDE_CODE_PROFILE.sessions;

describe("a fresh start pins a claude seat only without an operator's session choice", () => {
  test("a prompt that mentions resume is not a flag, and the resulting pin is read back", () => {
    const prompt = ["--append-system-prompt=see --resume docs"];
    const start = sessions.freshStart(prompt, () => PIN);
    expect(start).toEqual({ extraArgs: [...prompt, "--session-id", PIN], runningSessionId: PIN });
    expect(sessions.sessionOfLaunch(start.extraArgs)).toBe(PIN);
    expect(sessions.isRunningSessionAsked).toBe(false);
    expect(sessions.argsKeptOnResume(start.extraArgs)).toEqual(prompt);
  });

  test("short and long continue forms leave the prompt alone wherever the switch appears", () => {
    const kept = ["--verbose", "a prompt"];
    for (const sessionId of [undefined, "   "]) {
      expect(sessions.resume?.(sessionId)).toEqual({ ok: true, value: ["-c"] });
    }
    for (const flag of ["-c", "--continue"]) {
      for (const args of [
        [flag, ...kept],
        ["--verbose", flag, "a prompt"],
      ]) {
        expect(sessions.freshStart(args, () => PIN)).toEqual({
          extraArgs: args,
          runningSessionId: undefined,
        });
        expect(sessions.sessionOfLaunch(args)).toBeUndefined();
        expect(sessions.argsKeptOnResume(args)).toEqual(kept);
      }
    }
  });

  test("only nonempty explicit choices name a running session; -r keeps = but cannot consume another flag", () => {
    const attached = ["-r=chosen"];
    expect(sessions.freshStart(attached, () => PIN)).toEqual({
      extraArgs: attached,
      runningSessionId: "=chosen",
    });
    expect(sessions.declaredSession(["-rchosen"])).toBe("chosen");
    const picker = ["-r", "--verbose"];
    expect(sessions.freshStart(picker, () => PIN)).toEqual({
      extraArgs: picker,
      runningSessionId: undefined,
    });
    expect(sessions.argsKeptOnResume(picker)).toEqual(["--verbose"]);

    const args = ["--session-id="];
    expect(sessions.freshStart(args, () => PIN)).toEqual({ extraArgs: args, runningSessionId: "" });
    expect(sessions.sessionOfLaunch(args)).toBeUndefined();
  });

  test("forking a resume keeps the choice but loses the resumed id", () => {
    const resume = sessions.resume?.("chosen");
    expect(resume).toEqual({ ok: true, value: ["--resume", "chosen"] });
    const args = ["--resume", "chosen"];
    expect(sessions.sessionOfLaunch(args)).toBe("chosen");
    const fork = [...args, "--fork-session"];
    expect(sessions.freshStart(fork, () => PIN)).toEqual({ extraArgs: fork, runningSessionId: undefined });
    expect(sessions.sessionOfLaunch(fork)).toBeUndefined();
  });
});

test("resume preserves prompts and lookalike flags when removing session choices", () => {
  const kept = ["--append-system-prompt=see --resume docs", "--resume-notes", "--session-idle", "prompt"];
  const declared = [
    "-rone",
    "-r=two",
    "--continue=yes",
    "--fork-session=yes",
    "-c",
    "--session-id",
    PIN,
    "--session-id=old",
    "--resume=previous",
    "-r",
    "other",
    ...kept,
    "--resume",
  ];
  const before = [...declared];
  expect(sessions.argsKeptOnResume(declared)).toEqual(kept);
  expect(declared).toEqual(before);
});
