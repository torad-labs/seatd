import { expect, test } from "bun:test";
import { readHarnessProfilesCheckResult } from "./verb-harness-profiles-check.ts";
import { VERB_TABLE } from "./verbs.ts";

/*
 * `harnessProfilesCheck`'s reply as a client reads it: the file, whether a reload would take it, and what the daemon
 * would add and warn of, or why it would keep what it has.
 */

test("a usable file's reply from a daemon that predates model switches reads as none in force", () => {
  const read = readHarnessProfilesCheckResult({
    file: "/root/harness-profiles.json",
    usable: true,
    providers: ["goose"],
    warnings: ["goose: unknown key colour"],
  });
  expect(read).toEqual({
    ok: true,
    value: {
      file: "/root/harness-profiles.json",
      isUsable: true,
      providers: ["goose"],
      warnings: ["goose: unknown key colour"],
      switches: [],
      reason: undefined,
    },
  });
});

test("a usable file's reply carries the model switches in force, each naming its source", () => {
  const line = "claude: claude-antigravity-- starts /home/a/.local/bin/seatd-pipe --acp (from splice)";
  const read = readHarnessProfilesCheckResult({
    file: "/root/harness-profiles.json",
    usable: true,
    providers: [],
    warnings: [],
    switches: [line],
  });
  expect(read).toMatchObject({ ok: true, value: { switches: [line] } });
  expect(
    readHarnessProfilesCheckResult({
      file: "/root/harness-profiles.json",
      usable: true,
      providers: [],
      warnings: [],
      switches: "not a list",
    }),
  ).toMatchObject({ ok: false });
});

test("a refused file's reply carries the daemon's reason", () => {
  const read = readHarnessProfilesCheckResult({
    file: "/root/harness-profiles.json",
    usable: false,
    providers: [],
    warnings: [],
    reason: "profile 1 (goose): executable must be a non-empty string",
  });
  expect(read).toMatchObject({
    ok: true,
    value: { isUsable: false, reason: expect.stringContaining("goose") },
  });
});

test("a reply with no verdict is a protocol break, and the verb takes no arguments", () => {
  expect(readHarnessProfilesCheckResult({ file: "/root/harness-profiles.json" })).toMatchObject({
    ok: false,
  });
  expect(VERB_TABLE.harnessProfilesCheck.parseArguments(undefined)).toEqual({ ok: true, value: {} });
  expect(VERB_TABLE.harnessProfilesCheck.targetArgument).toBeUndefined();
});
