import { expect, test } from "bun:test";
import { parseConfiguredProfiles } from "../../../daemon/src/features/harnesses/configured-profile.policy.ts";
import shipped from "../../../daemon/src/features/harnesses/default-profiles.json" with { type: "json" };
import terminal from "../../../pipe/src/drivers/agy/agy-terminal.json" with { type: "json" };
import { acceptedProfiles } from "../../../pipe/src/pipe/pipe-accepted-profiles.policy.ts";
import { judgeProfiles } from "./doctor-profiles.policy.ts";

/*
 * Doctor's judge of `harness-profiles.json` takes and refuses the files the daemon does, so what doctor says never
 * differs from whether the daemon starts. The pipe reads AGY's terminal settings from that file and holds its own copy
 * of the daemon's rule, as the pipe imports no other app, so its agreement with the daemon is held here, for every
 * profile the daemon ships, patched by provider and by executable, and for a name it does not ship.
 */

const NAMES = new Map([[terminal.harness, terminal.profileNames]]);

function judged(text: string): boolean {
  return judgeProfiles({ env: {}, file: { path: "/root/harness-profiles.json", text } }).ok;
}

test("doctor judges a file as the daemon does: a patch of part of an executable, and one whose names are not whole", () => {
  const partial = { provider: "openclaw", executable: { basename: "my-openclaw" } };
  const again = { executable: { basename: "my-openclaw" }, wakeText: "go" };
  for (const [entries, isTaken] of [
    [[partial], true],
    [[partial, again], true],
    [[{ provider: "openclaw", executable: { basename: "" } }], false],
    [[{ provider: "claude", executable: { basename: "my-claude" } }], false],
    [[{ provider: "goose", executable: { basename: "goose" } }], false],
  ] as const) {
    const text = JSON.stringify(entries);
    expect(parseConfiguredProfiles(text).ok, text).toBe(isTaken);
    expect(judged(text), text).toBe(isTaken);
  }
});

/** The names a file entry may patch a shipped profile by: each one's provider, and its executable's name. */
function shippedNames(): readonly Readonly<Record<string, string>>[] {
  return shipped.flatMap((profile) => {
    const { executable } = profile;
    let name = "";
    if (typeof executable === "string") {
      name = executable;
    } else {
      name = executable.basename;
    }
    return [{ provider: profile.provider }, { executable: name }];
  });
}

test("the pipe reads AGY's terminal settings only from an entry that the daemon accepts, never from a nameless one", () => {
  const settings = {
    pipeHarnessMap: { harnesses: { [terminal.harness]: { terminal: { pressWaitMs: 1 } } } },
  };
  const text = JSON.stringify([settings]);
  expect(parseConfiguredProfiles(text).ok).toBe(false);
  expect(judged(text)).toBe(false);
  expect(acceptedProfiles([settings], NAMES)).toEqual({
    profiles: [],
    problems: [
      'profile 1 has no executable and patches no profile declared before it (give it a provider, such as "claude"); the daemon refuses such a file, so none of its settings are used',
    ],
  });
  for (const names of [...shippedNames(), { provider: "unshipped" }, { executable: "unshipped" }]) {
    const entry = { ...names, ...settings };
    const isTaken = parseConfiguredProfiles(JSON.stringify([entry])).ok;
    const read = acceptedProfiles([entry], NAMES);

    expect({ names, isRead: read.problems.length === 0 }).toEqual({ names, isRead: isTaken });
  }
});
