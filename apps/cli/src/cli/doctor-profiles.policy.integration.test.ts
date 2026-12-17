import { expect, test } from "bun:test";
import { parseConfiguredProfiles } from "../../../feature-daemon/src/features/harnesses/configured-profile.policy.ts";
import shipped from "../../../feature-daemon/src/features/harnesses/default-profiles.json" with {
  type: "json",
};
import { readAgentChecks } from "../../../pipe/src/check/check-data.policy.ts";
import type { AgentCheck } from "../../../pipe/src/check/check-data.types.ts";
import builtIn from "../../../pipe/src/check/check-defaults.json" with { type: "json" };
import { judgeProfiles } from "./doctor-profiles.policy.ts";

/*
 * The agent check override `docs/harness-profiles.md` shows, as a person copies it into `harness-profiles.json`. This
 * protects that the example is a file the daemon takes (its own parser and doctor's judge both), so following the
 * docs never stops a daemon from starting, and that the pipe reads the override from it; and that an entry with no
 * provider, which the daemon refuses, steers no check. The pipe holds its own copy of the daemon's rule for such an
 * entry, as the pipe imports no other app, so its agreement with the daemon is held here, for every profile the
 * daemon ships, patched by provider and by executable, and for a name it does not ship.
 */

const DOCS = Bun.fileURLToPath(new URL("../../../../docs/harness-profiles.md", import.meta.url));
const MARK = "<!-- agent-check-override-example -->";
const FENCE = "```";
const DOCUMENTED_GIVEN_MS = 8000;

function antigravityOf(read: ReturnType<typeof readAgentChecks>): AgentCheck | undefined {
  return Object.values(read.checks).find((check) => check.harness === "antigravity");
}

async function documentedExample(): Promise<string> {
  const docs = await Bun.file(DOCS).text();
  const after = docs.slice(docs.indexOf(MARK) + MARK.length);
  const opened = after.indexOf("\n", after.indexOf(FENCE)) + 1;
  return after.slice(opened, after.indexOf(FENCE, opened));
}

test("the documented check override is a file the daemon takes, and the pipe reads its override", async () => {
  const text = await documentedExample();

  expect(parseConfiguredProfiles(text).ok).toBe(true);
  expect(judgeProfiles({ env: {}, file: { path: "/root/harness-profiles.json", text } }).ok).toBe(true);
  const read = readAgentChecks({ builtIn, profiles: JSON.parse(text) });
  expect(read.problems).toEqual([]);
  expect(antigravityOf(read)?.bounds.givenMs).toBe(DOCUMENTED_GIVEN_MS);
});

test("an override entry with no provider is refused by the daemon and steers no check", () => {
  const entry = { pipeHarnessMap: { harnesses: { antigravity: { check: { bounds: { givenMs: 1 } } } } } };
  const text = JSON.stringify([entry]);

  expect(parseConfiguredProfiles(text).ok).toBe(false);
  expect(judgeProfiles({ env: {}, file: { path: "/root/harness-profiles.json", text } }).ok).toBe(false);
  const read = readAgentChecks({ builtIn, profiles: [entry] });
  expect(antigravityOf(read)?.bounds.givenMs).not.toBe(1);
  expect(read.problems).toEqual([
    'profile 1 has no executable and patches no profile declared before it (give it a provider, such as "claude"); the daemon refuses such a file, so none of its check overrides are used',
  ]);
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

test("the pipe reads a check override from an entry exactly when the daemon takes the entry", () => {
  for (const names of [...shippedNames(), { provider: "unshipped" }, { executable: "unshipped" }]) {
    const entry = {
      ...names,
      pipeHarnessMap: { harnesses: { antigravity: { check: { bounds: { givenMs: 1 } } } } },
    };
    const isTaken = parseConfiguredProfiles(JSON.stringify([entry])).ok;
    const read = readAgentChecks({ builtIn, profiles: [entry] });

    expect({ names, isRead: read.problems.length === 0 }).toEqual({ names, isRead: isTaken });
  }
});
