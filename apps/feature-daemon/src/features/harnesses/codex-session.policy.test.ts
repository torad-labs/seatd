import { describe, expect, test } from "bun:test";
import { CODEX_PROFILE } from "./codex.policy.ts";

const SESSION = "019a2b3c-0000-7000-8000-00000000000a";

const sessions: typeof CODEX_PROFILE.sessions = CODEX_PROFILE.sessions;

function sessionOf(...args: readonly string[]): string | undefined {
  return sessions.sessionOfLaunch(args);
}

describe("the session a codex launch runs", () => {
  test("a profile value cannot turn a fork into a resume or vice versa", () => {
    expect(sessionOf("-p", "fork", "resume", SESSION)).toBe(SESSION);
    expect(sessionOf("-p", "resume", "fork", SESSION)).toBeUndefined();
    expect(sessionOf("exec", "fork", SESSION)).toBeUndefined();
  });

  test("root and exec take one prompt each before resume, which takes an id and one prompt", () => {
    const args = ["hello", "exec", "work", "resume", SESSION, "carry on"];
    expect(sessions.sessionOfLaunch(args)).toBe(SESSION);
    expect(sessionOf(...args, "extra")).toBeUndefined();
    expect(sessionOf("hello", "resume", SESSION, "carry on")).toBe(SESSION);
    expect(sessionOf("hello", "world", "resume", SESSION)).toBeUndefined();
  });

  test("a selector after -- is positional, even when spelled like a subcommand or flag", () => {
    expect(sessionOf("--", "resume", SESSION)).toBeUndefined();
    expect(sessionOf("resume", "--", SESSION, "--last")).toBe(SESSION);
  });

  test("only exec resume bounds a separate image list, unlike an attached image or a following flag", () => {
    const image = ["-i", "a.png"];
    expect(sessionOf("exec", "resume", ...image, SESSION)).toBe(SESSION);
    expect(sessionOf("resume", ...image, SESSION)).toBeUndefined();
    expect(sessionOf("exec", ...image, "resume", SESSION)).toBeUndefined();
    expect(sessionOf("--image", "a.png", "exec", "resume", SESSION)).toBeUndefined();
    expect(sessionOf("-ia.png", "--image=b.png", "exec", "resume", SESSION)).toBe(SESSION);
    expect(sessionOf(...image, "b.png", "-m", "-", "resume", SESSION)).toBe(SESSION);
  });

  test("implicit selectors override an explicit id in every option position", () => {
    for (const selector of ["--last", "--worktree"]) {
      for (const prefix of [["resume"], ["exec", "resume"]]) {
        const tail = [SESSION, "prompt"];
        for (let i = 0; i <= tail.length; i += 1) {
          const args = [...prefix, ...tail.slice(0, i), selector, ...tail.slice(i)];
          expect(sessionOf(...args), args.join(" ")).toBeUndefined();
        }
      }
    }
  });

  test("exec resume accepts global aliases and its model option, not the root's directory and approval flags", () => {
    const prefix = ["--not-so-yolo", "exec", "--experimental-json", "-C", "/srv/checkout", "resume"];
    expect(sessionOf(...prefix, "--yolo", "--experimental-json", "-m", "gpt-5", SESSION)).toBe(SESSION);
    expect(sessionOf(...prefix, "--approve-for-me", SESSION)).toBeUndefined();
    expect(sessionOf(...prefix, "-C", "/srv/checkout", SESSION)).toBeUndefined();
  });

  test("a value can be stdin but cannot be another flag, and a switch cannot take a value", () => {
    expect(sessionOf("-m", "-", "--oss", "resume", SESSION)).toBe(SESSION);
    expect(sessionOf("-m", "--oss", "resume", SESSION)).toBeUndefined();
    expect(sessionOf("--oss=true", "resume", SESSION)).toBeUndefined();
  });
});

describe("what can bind a codex launch to a session", () => {
  test("an unknown option prevents association only where it could consume a word", () => {
    expect(sessionOf("--unknown", "exec", "resume", SESSION)).toBeUndefined();
    expect(sessionOf("--unknown=1", "exec", "resume", SESSION, "--unknown")).toBe(SESSION);
    expect(sessionOf("exec", "resume", "--unknown", SESSION)).toBeUndefined();
  });

  test("a resume must belong to the running command, not help or another subcommand", () => {
    const resume = ["resume", SESSION];
    expect(sessionOf("exec", ...resume)).toBe(SESSION);
    expect(sessionOf("exec", ...resume, "--help")).toBeUndefined();
    for (const command of ["execpolicy", "review", "a"]) {
      expect(sessionOf(command, ...resume), command).toBeUndefined();
    }
  });

  test("only a UUID binds a resume; braces and a lower-case URN require hyphens", () => {
    const read = (id: string): string | undefined => sessionOf("e", "resume", id);
    expect(sessionOf("resume")).toBeUndefined();
    expect(sessionOf("exec", "resume", "my-thread")).toBeUndefined();
    expect(sessionOf("exec", "resume", ` ${SESSION}`)).toBeUndefined();
    const upper = SESSION.toUpperCase();
    const compact = upper.replaceAll("-", "");
    expect(read(upper)).toBe(SESSION);
    expect(read(compact)).toBe(SESSION);
    expect(read(`{${upper}}`)).toBe(SESSION);
    expect(read(`urn:uuid:${upper}`)).toBe(SESSION);
    expect(read(`{${compact}}`)).toBeUndefined();
    expect(read(`urn:uuid:${compact}`)).toBeUndefined();
    expect(read(`{urn:uuid:${upper}}`)).toBeUndefined();
    expect(read(`URN:UUID:${upper}`)).toBeUndefined();
  });

  test("the daemon resumes interactively without losing the declared options or binding a fresh start", () => {
    const declared = ["-C", "/srv/checkout", "--model", "gpt-5", "-c", "model_reasoning_effort=high"];
    expect(sessions.sessionOfLaunch(declared)).toBeUndefined();
    const resume = sessions.resume?.(SESSION);
    expect(resume).toEqual({ ok: true, value: ["resume", SESSION] });
    if (resume?.ok !== true) {
      throw new Error("codex refused a resume by id");
    }
    const kept = sessions.argsKeptOnResume(declared);
    expect(kept).toEqual(declared);
    expect(sessionOf(...kept, ...resume.value)).toBe(SESSION);
  });
});
