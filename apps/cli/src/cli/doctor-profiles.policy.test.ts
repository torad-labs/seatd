import { describe, expect, test } from "bun:test";
import { judgeProfiles } from "./doctor-profiles.policy.ts";

/*
 * `seatd doctor`'s profiles read with no daemon to ask: what the daemon would take passes, and what it would refuse
 * fails with why, for the mistakes an operator makes most.
 */

const PATH = "/root/harness-profiles.json";

function judged(profiles: unknown): ReturnType<typeof judgeProfiles> {
  return judgeProfiles({ env: {}, file: { path: PATH, text: JSON.stringify(profiles) } });
}

/** `{session}` and `${VAR}` as a profile writes them, without a template literal's own placeholder. */
const SESSION_FILE = ["{session}", ".jsonl"].join("");

function sessionFilesAt(path: string): unknown {
  return [{ provider: "goose", executable: "goose", transcripts: { format: "sessionFiles", path } }];
}

describe("what the daemon would take", () => {
  test("patches may name built-ins or a new profile declared earlier in the file", () => {
    const declared = { provider: "goose", executable: { kind: "bareName", name: "goose" } };
    const patch = { provider: "goose", wakeText: "go" };
    const shell = { provider: "shell", wakeText: "hi" };
    expect(
      judged([
        { executable: "codex", wakeText: "wake up" },
        { provider: "claude", wakeText: "wake up" },
        declared,
        patch,
      ]),
    ).toEqual({ ok: true, value: `built-in profiles, and 4 configured profile(s) in ${PATH}` });
    expect(judged([patch, declared, shell])).toEqual({
      ok: false,
      error: `${PATH} profile 1 (goose): has no executable and patches no profile declared before it`,
    });
    expect(judged([declared, patch, shell])).toEqual({
      ok: false,
      error: `${PATH} profile 3 (shell): has no executable and patches no profile declared before it`,
    });
  });
});

describe("what the daemon would refuse", () => {
  test("a new executable needs a plain provider, not a path or a blank", () => {
    expect(judged([{ executable: "goose" }])).toMatchObject({
      ok: false,
      error: expect.stringContaining("no provider"),
    });
    for (const provider of ["team/goose", " goose", "goose ", ""]) {
      expect(judged([{ provider, executable: "goose" }]), provider).toMatchObject({
        ok: false,
        error: expect.stringContaining("provider must be a plain name"),
      });
    }
  });

  test("absolute and home session templates must have safe segments and a session placeholder", () => {
    const homeFallback = ["$", "{GOOSE_HOME:-~/.goose}/sessions/", SESSION_FILE].join("");
    expect(judged(sessionFilesAt(homeFallback))).toEqual({
      ok: true,
      value: `built-in profiles, and 1 configured profile(s) in ${PATH}`,
    });
    expect(judged(sessionFilesAt(`/var/goose/sessions/${SESSION_FILE}`))).toMatchObject({ ok: true });
    expect(judged(sessionFilesAt(`~/.goose/sessions/${SESSION_FILE}`))).toMatchObject({ ok: true });
    for (const path of [
      `~/.goose/../sessions/${SESSION_FILE}`,
      `~/.goose/./sessions/${SESSION_FILE}`,
      `~/.goose/*/${SESSION_FILE}`,
      `~/.goose//sessions/${SESSION_FILE}`,
      "~/.goose/sessions/",
      "~/.goose/static.jsonl",
    ]) {
      expect(judged(sessionFilesAt(path)), path).toMatchObject({ ok: false });
    }
  });
});
