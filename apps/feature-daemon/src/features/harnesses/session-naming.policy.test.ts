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

function line(entry: Record<string, string>): string {
  return JSON.stringify(entry);
}

/** One line of Codex's session index, as Codex writes it. */
function indexLine(id: string, name: string): string {
  return `{"id":"${id}","thread_name":"${name}","updated_at":"2026-11-18T03:52:05Z"}`;
}

describe("a Claude Code seat's session is named at launch", () => {
  test("a start gains --name with the seat's name after its own arguments", () => {
    expect(namedLaunchArgs(CLAUDE, { args: ["--model", "opus"], name: "seatd-dev-claude" })).toEqual([
      "--model",
      "opus",
      "--name",
      "seatd-dev-claude",
    ]);
  });

  test("--name goes before a --, after which it would be the program's positional words", () => {
    expect(
      namedLaunchArgs(CLAUDE, { args: ["--print", "--", "--name", "is a prompt"], name: "seat" }),
    ).toEqual(["--print", "--name", "seat", "--", "--name", "is a prompt"]);
  });

  test("arguments that name the session already, alone or attached, keep their name", () => {
    expect(namedLaunchArgs(CLAUDE, { args: ["-n", "mine"], name: "seat" })).toEqual(["-n", "mine"]);
    expect(namedLaunchArgs(CLAUDE, { args: ["--name=mine"], name: "seat" })).toEqual(["--name=mine"]);
  });

  test("only the profile's own program is named by an argument; a head that shares it as an alias keeps its argv", () => {
    const claude = builtInProfileOf("claude");
    expect(launchNamingOf(claude, "/usr/local/bin/claude")).toEqual(CLAUDE);
    expect(launchNamingOf(claude, "/home/m/.local/bin/claude-kimi")).toBeUndefined();
    expect(launchNamingOf(builtInProfileOf("codex"), "/usr/bin/codex")).toBeUndefined();
  });

  test("a harness with no launch name, or no naming at all, launches with its arguments as they are", () => {
    expect(namedLaunchArgs(CODEX, { args: ["--yolo"], name: "seat" })).toEqual(["--yolo"]);
    expect(namedLaunchArgs(undefined, { args: ["-l"], name: "seat" })).toEqual(["-l"]);
  });
});

describe("the name a launch's own arguments set", () => {
  test("a naming flag the starter passed is the launch speaking, alone or attached", () => {
    expect(launchNameIn(CLAUDE, ["claude", "-n", "eli", "--model", "opus"])).toBe("eli");
    expect(launchNameIn(CLAUDE, ["claude", "--name=eli"])).toBe("eli");
    expect(launchNameIn(CLAUDE, ["claude", "--name", "eli"])).toBe("eli");
  });

  test("no naming flag in the launch sets no name", () => {
    expect(launchNameIn(CLAUDE, ["claude", "--model", "opus"])).toBeUndefined();
    expect(launchNameIn(CODEX, ["codex", "--yolo"])).toBeUndefined();
  });

  test("a naming flag after a -- is the program's positional words, and one with no value names nothing", () => {
    expect(launchNameIn(CLAUDE, ["claude", "--", "-n", "eli"])).toBeUndefined();
    expect(launchNameIn(CLAUDE, ["claude", "-n"])).toBeUndefined();
  });
});

describe("only a name a person gave counts", () => {
  test("Claude Code: the newest custom-title is a person's, and its automatic ai-title never is", () => {
    const lines = [
      line({ type: "custom-title", customTitle: "seatd-dev-claude", sessionId: SESSION }),
      line({ type: "ai-title", aiTitle: "Fix the composer", sessionId: SESSION }),
      line({ type: "custom-title", customTitle: "composer fix", sessionId: SESSION }),
      line({ type: "ai-title", aiTitle: "Composer work", sessionId: SESSION }),
    ];
    const names = namedEntriesIn(CLAUDE, lines).map((entry) => entry.name);
    expect(names).toEqual(["seatd-dev-claude", "composer fix"]);
    expect(personNameOf(CLAUDE, { names, seatNames: new Set(["seatd-dev-claude"]) })).toBe("composer fix");
  });

  test("Claude Code: a newest name that is the seat's own is no person's, whatever came before it", () => {
    const names = ["seatd-dev-claude", "composer fix", "seatd-dev-composer-fix-2"];
    expect(
      personNameOf(CLAUDE, { names, seatNames: new Set(["seatd-dev-claude", "seatd-dev-composer-fix-2"]) }),
    ).toBeUndefined();
  });

  test("Codex: a session's first index line is Codex's own title, and a later one a person's rename", () => {
    const other = "01a1f183-3aa0-7e73-afd6-100b5784643b";
    const lines = [indexLine(SESSION, "Fix the composer"), indexLine(other, "Review kernels")];
    const first = namedEntriesIn(CODEX, lines).filter((entry) => entry.session === SESSION);
    expect(
      personNameOf(CODEX, { names: first.map((entry) => entry.name), seatNames: new Set() }),
    ).toBeUndefined();
    const renamed = [...first.map((entry) => entry.name), "webapp-perf"];
    expect(personNameOf(CODEX, { names: renamed, seatNames: new Set() })).toBe("webapp-perf");
  });

  test("Codex: a name seatd gave first is the seat's, so Codex's own title after it is still not a person's", () => {
    const seatNames = new Set(["seatd-dev-codex"]);
    expect(
      personNameOf(CODEX, { names: ["seatd-dev-codex", "Fix the composer"], seatNames }),
    ).toBeUndefined();
    expect(personNameOf(CODEX, { names: ["seatd-dev-codex", "Fix the composer", "perf"], seatNames })).toBe(
      "perf",
    );
  });
});

describe("seatd names a session the way its harness does", () => {
  test("a Claude Code transcript gains a custom-title entry", () => {
    expect(JSON.parse(namingEntryOf(CLAUDE, { name: "seatd-dev-fix", session: SESSION, now: "t" }))).toEqual({
      type: "custom-title",
      customTitle: "seatd-dev-fix",
      sessionId: SESSION,
    });
  });

  test("a Codex index gains a thread_name line with its time", () => {
    const now = "2026-11-18T10:00:00.000Z";
    expect(namingEntryOf(CODEX, { name: "seatd-dev-codex", session: SESSION, now })).toBe(
      `{"id":"${SESSION}","thread_name":"seatd-dev-codex","updated_at":"${now}"}`,
    );
  });
});

describe("sessions.name is profile data", () => {
  test("a patch moves where a harness keeps its names, with no release", () => {
    const parsed = parseConfiguredProfiles(
      JSON.stringify([{ provider: "codex", sessions: { name: { file: "~/.codex-next/names.jsonl" } } }]),
    );
    expect(parsed.ok && parsed.value[0]?.sessionNaming?.file).toEqual({
      kind: "shared",
      path: "~/.codex-next/names.jsonl",
    });
  });

  test("an entry that would not carry the name and the session is refused", () => {
    // The patch names a field the shipped entry never fills, so a line seatd wrote could carry no name.
    const parsed = parseConfiguredProfiles(
      JSON.stringify([{ provider: "codex", sessions: { name: { nameField: "title" } } }]),
    );
    expect(parsed.ok).toBe(false);
  });

  test("null removes a harness's naming", () => {
    const parsed = parseConfiguredProfiles(
      JSON.stringify([{ provider: "claude", sessions: { name: null } }]),
    );
    expect(parsed.ok && parsed.value[0]?.sessionNaming).toBeUndefined();
  });
});
