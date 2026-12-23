import { describe, expect, test } from "bun:test";
import { builtInProfileOf, parseConfiguredProfiles } from "./configured-profile.policy.ts";
import type { SessionNaming } from "./harness.types.ts";
import { launchNameIn, launchNamingOf, namedLaunchArgs, namingEntryOf } from "./session-naming.policy.ts";
import { namedEntriesIn, personNameOf } from "./session-person-name.policy.ts";

function shippedNaming(provider: string): SessionNaming {
  const naming = builtInProfileOf(provider).sessionNaming;
  if (naming === undefined) {
    throw new Error(`the shipped ${provider} profile names no sessions`);
  }
  return naming;
}

const CLAUDE = shippedNaming("claude");
const CODEX = shippedNaming("codex");
const SESSION = "4d1c0f4e-7a51-4a8e-9f0e-8f4b7c2a1d10";

describe("a Claude Code seat's session is named at launch", () => {
  test("only options before -- can supply a name or receive the seat name", () => {
    const args = ["--print", "--", "--name", "is a prompt"];
    expect(launchNameIn(CLAUDE, args)).toBeUndefined();
    const named = namedLaunchArgs(CLAUDE, { args, name: "seat" });
    expect(named).toEqual(["--print", "--name", "seat", "--", "--name", "is a prompt"]);
    expect(launchNameIn(CLAUDE, named)).toBe("seat");
  });

  test("existing naming options survive launch and a missing value names nothing", () => {
    const short = ["-n", "mine", "--model", "opus"];
    const attached = ["--name=mine"];
    expect(namedLaunchArgs(CLAUDE, { args: short, name: "seat" })).toEqual(short);
    expect(namedLaunchArgs(CLAUDE, { args: attached, name: "seat" })).toEqual(attached);
    expect(launchNameIn(CLAUDE, short)).toBe("mine");
    expect(launchNameIn(CLAUDE, attached)).toBe("mine");
    expect(launchNameIn(CLAUDE, ["-n"])).toBeUndefined();
  });

  test("only the profile's own program is named by an argument; a head that shares it as an alias keeps its argv", () => {
    const claude = builtInProfileOf("claude");
    expect(launchNamingOf(claude, "/usr/local/bin/claude")).toEqual(CLAUDE);
    expect(launchNamingOf(claude, "/home/m/.local/bin/claude-kimi")).toBeUndefined();
    expect(launchNamingOf(builtInProfileOf("codex"), "/usr/bin/codex")).toBeUndefined();
  });
});

describe("only a name a person gave counts", () => {
  test("Claude keeps custom titles, not automatic titles, and a later seat name supersedes a rename", () => {
    const seat = "seatd-dev-claude";
    const first = namingEntryOf(CLAUDE, { session: SESSION, name: seat, now: "t" });
    expect(JSON.parse(first)).toEqual({ type: "custom-title", customTitle: seat, sessionId: SESSION });
    const entries = namedEntriesIn(CLAUDE, [
      first,
      JSON.stringify({ type: "custom-title", customTitle: "composer fix", sessionId: SESSION }),
      JSON.stringify({ type: "ai-title", customTitle: "automatic", sessionId: SESSION }),
      '{"type":',
    ]);
    expect(entries).toEqual([
      { session: SESSION, name: seat },
      { session: SESSION, name: "composer fix" },
    ]);
    const names = entries.map((entry) => entry.name);
    const seatNames = new Set([seat]);
    expect(personNameOf(CLAUDE, { names, seatNames })).toBe("composer fix");
    expect(personNameOf(CLAUDE, { names: [...names, seat], seatNames })).toBeUndefined();
  });

  test("Codex's first non-seat title is automatic even when seatd wrote an index line first", () => {
    const seat = "seatd-dev-codex";
    const now = "2026-11-18T10:00:00.000Z";
    const first = namingEntryOf(CODEX, { name: seat, session: SESSION, now });
    expect(first).toBe(`{"id":"${SESSION}","thread_name":"${seat}","updated_at":"${now}"}`);
    const entries = namedEntriesIn(CODEX, [
      first,
      '{"id":"other","thread_name":"Review kernels"}',
      `{"id":"${SESSION}","thread_name":"Fix the composer"}`,
    ]);
    const names = entries.filter((entry) => entry.session === SESSION).map((entry) => entry.name);
    expect(names).toEqual([seat, "Fix the composer"]);
    const seatNames = new Set([seat]);
    expect(personNameOf(CODEX, { names, seatNames })).toBeUndefined();
    expect(personNameOf(CODEX, { names: [...names, "perf"], seatNames })).toBe("perf");
  });
});

describe("sessions.name is profile data", () => {
  test("one provider can move its titles while another opts out of naming entirely", () => {
    const path = "~/.codex-next/names.jsonl";
    const parsed = parseConfiguredProfiles(
      JSON.stringify([
        { provider: "codex", sessions: { name: { file: path } } },
        { provider: "claude", sessions: { name: null } },
      ]),
    );
    if (!parsed.ok) {
      throw new Error(parsed.error);
    }
    expect(parsed.value.map((profile) => [profile.provider, profile.sessionNaming?.file])).toEqual([
      ["codex", { kind: "shared", path }],
      ["claude", undefined],
    ]);
    expect(parsed.value[1]?.sessionNaming).toBeUndefined();
  });

  test("an entry that would not carry the name and the session is refused", () => {
    // The patch names a field the shipped entry never fills, so a line seatd wrote could carry no name.
    const parsed = parseConfiguredProfiles(
      JSON.stringify([{ provider: "codex", sessions: { name: { nameField: "title" } } }]),
    );
    expect(parsed.ok).toBe(false);
  });
});
