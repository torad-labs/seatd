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
  test("a built-in patched by provider or by executable, and a new profile with both", () => {
    expect(judged([{ provider: "claude", wakeText: "wake up" }])).toMatchObject({ ok: true });
    expect(judged([{ executable: "codex", wakeText: "wake up" }])).toMatchObject({ ok: true });
    expect(judged([{ provider: "goose", executable: { kind: "bareName", name: "goose" } }])).toEqual({
      ok: true,
      value: `built-in profiles, and 1 configured profile(s) in ${PATH}`,
    });
  });

  test("a later entry may patch a profile an earlier entry declared", () => {
    expect(
      judged([
        { provider: "goose", executable: "goose" },
        { provider: "goose", wakeText: "go" },
      ]),
    ).toMatchObject({ ok: true });
  });

  test("a session file path under an absolute or a home folder", () => {
    expect(judged(sessionFilesAt(`/var/goose/sessions/${SESSION_FILE}`))).toMatchObject({ ok: true });
    expect(judged(sessionFilesAt(`~/.goose/sessions/${SESSION_FILE}`))).toMatchObject({ ok: true });
  });
});

describe("what the daemon would refuse", () => {
  test("shell is no built-in profile a file can patch by name", () => {
    expect(judged([{ provider: "shell", wakeText: "hi" }])).toMatchObject({
      ok: false,
      error: expect.stringContaining("patches no profile declared before it"),
    });
  });

  test("a new profile with no provider", () => {
    expect(judged([{ executable: "goose" }])).toMatchObject({
      ok: false,
      error: expect.stringContaining("no provider"),
    });
  });

  test("a provider with a slash, untrimmed, or empty", () => {
    for (const provider of ["team/goose", " goose", "goose ", ""]) {
      expect(judged([{ provider, executable: "goose" }])).toMatchObject({
        ok: false,
        error: expect.stringContaining("provider must be a plain name"),
      });
    }
  });

  test("a session file path with a '.', '..', '*' or empty segment, or a trailing slash", () => {
    for (const path of [
      `~/.goose/../sessions/${SESSION_FILE}`,
      `~/.goose/./sessions/${SESSION_FILE}`,
      `~/.goose/*/${SESSION_FILE}`,
      `~/.goose//sessions/${SESSION_FILE}`,
      "~/.goose/sessions/",
    ]) {
      expect(judged(sessionFilesAt(path))).toMatchObject({ ok: false });
    }
  });
});
