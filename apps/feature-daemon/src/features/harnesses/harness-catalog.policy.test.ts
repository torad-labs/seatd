import { describe, expect, test } from "bun:test";
import { parseConfiguredProfiles } from "./configured-profile.policy.ts";
import type { HarnessProfile } from "./harness.types.ts";
import { buildHarnessCatalog, type HarnessCatalog } from "./harness-catalog.policy.ts";

/** The catalog of the built-in profiles and the configured ones these JSON entries describe. */
function catalogWith(...entries: readonly unknown[]): HarnessCatalog {
  const configured = parseConfiguredProfiles(JSON.stringify(entries));
  if (!configured.ok) {
    throw new Error(configured.error);
  }
  const catalog = buildHarnessCatalog(configured.value);
  if (!catalog.ok) {
    throw new Error(catalog.error);
  }
  return catalog.value;
}

const builtIn = catalogWith();

describe("the built-in profiles", () => {
  test("describe actual program names without reserving legacy provider aliases", () => {
    expect(builtIn.profiles.map((profile) => profile.provider)).toEqual(["claude", "codex", "openclaw"]);
    expect(builtIn.profileOf("local")).toBeUndefined();
    expect(builtIn.profileOf("shell")).toBeUndefined();
    expect(builtIn.profileOf("aider")).toBeUndefined();
  });

  test("give trust its allowlist and the local harness's file name", () => {
    expect(builtIn.allowlist).toEqual(["claude", "codex"]);
    expect(builtIn.localHarnessBasename).toBe("openclaw");
  });

  test("allow an optional declared endpoint for openclaw", () => {
    expect(builtIn.endpointProviders).toEqual(["openclaw"]);
    expect(builtIn.profileOf("openclaw")?.endpointEnvKey).toBe("OPENAI_BASE_URL");
  });

  test("never wake a program without explicit configuration", () => {
    const wakes = builtIn.profiles.map((profile) => [profile.provider, profile.wakeText]);
    expect(wakes).toEqual([
      ["claude", undefined],
      ["codex", undefined],
      ["openclaw", undefined],
    ]);
  });

  test("resume claude and codex, and never openclaw", () => {
    const resumable = builtIn.profiles.filter((profile) => profile.sessions.resume !== undefined);
    expect(resumable.map((profile) => profile.provider)).toEqual(["claude", "codex"]);
  });

  test("read transcripts for claude and codex, each in its own format", () => {
    const formats = builtIn.profiles.map((profile) => [profile.provider, profile.transcripts?.format]);
    expect(formats).toEqual([
      ["claude", "processRecords"],
      ["codex", "dayFolders"],
      ["openclaw", undefined],
    ]);
  });
});

describe("the harness a launched seat runs", () => {
  const providerOf = (launch: { executable: string; isShell: boolean }): string | undefined =>
    builtIn.profileOfLaunch(launch)?.provider;

  test("is known by the executable's file name, wherever its trusted directory is", () => {
    expect(providerOf({ executable: "/usr/local/bin/codex", isShell: false })).toBe("codex");
    expect(providerOf({ executable: "/home/m/.local/bin/codex", isShell: false })).toBe("codex");
    expect(providerOf({ executable: "/usr/bin/claude", isShell: false })).toBe("claude");
    expect(providerOf({ executable: "/opt/harness/openclaw", isShell: false })).toBe("openclaw");
  });

  test("a login shell needs no built-in profile", () => {
    expect(providerOf({ executable: "/usr/bin/zsh", isShell: true })).toBeUndefined();
  });

  test("an executable no profile describes runs none", () => {
    expect(providerOf({ executable: "/usr/local/bin/codex-wrapper", isShell: false })).toBeUndefined();
    expect(providerOf({ executable: "/bin/bash", isShell: false })).toBeUndefined();
  });
});

describe("configured profiles join the built-in ones", () => {
  const catalog = catalogWith(
    { provider: "quill", executable: "quill" },
    { provider: "ink", executable: "ink-cli", endpointEnv: "INK_URL" },
  );

  test("after them, in the order given, and are found by provider and by launch", () => {
    expect(catalog.profiles.map((profile: HarnessProfile) => profile.provider)).toEqual([
      "claude",
      "codex",
      "openclaw",
      "quill",
      "ink",
    ]);
    expect(catalog.profileOf("quill")?.provider).toBe("quill");
    expect(catalog.profileOfLaunch({ executable: "/usr/bin/ink-cli", isShell: false })?.provider).toBe("ink");
  });

  test("their executables join trust's allowlist, and an endpoint variable makes them take an endpoint", () => {
    expect(catalog.allowlist).toEqual(["claude", "codex", "quill", "ink-cli"]);
    expect(catalog.endpointProviders).toEqual(["openclaw", "ink"]);
  });

  test("a built-in provider accepts recursive per-field overrides", () => {
    const changed = catalogWith({
      provider: "claude",
      inputBox: { prompt: ">" },
      sessions: { resume: ["--new-resume", "{session}"] },
      wakeText: "wake explicitly",
    });
    const profile = changed.profileOf("claude");
    expect(profile?.inputBox).toMatchObject({ prompt: ">", ruleGlyph: "─", indent: 2 });
    expect(profile?.sessions.resume?.("known")).toEqual({ ok: true, value: ["--new-resume", "known"] });
    expect(profile?.sessions.freshStart([], () => "new").extraArgs).toEqual(["--session-id", "new"]);
    expect(profile?.wakeText).toBe("wake explicitly");
  });

  test("an executable basename also selects the default to override", () => {
    const changed = catalogWith({ executable: "claude", inputBox: { prompt: "λ" } });
    expect(changed.profileOf("claude")?.inputBox?.prompt).toBe("λ");
    expect(changed.profiles.filter((profile) => profile.provider === "claude")).toHaveLength(1);
  });

  test("null removes an optional default and repeated patches merge", () => {
    const changed = catalogWith(
      { provider: "claude", inputBox: null, dialogs: [], sessions: null },
      { provider: "claude", wakeText: "only when asked" },
    );
    const profile = changed.profileOf("claude");
    expect(profile?.inputBox).toBeUndefined();
    expect(profile?.heldPasteDialogs).toEqual([]);
    expect(profile?.sessions.resume).toBeUndefined();
    expect(profile?.wakeText).toBe("only when asked");
  });
});

test("status matchers are optional profile data, with warnings for future fields", () => {
  const profile = catalogWith({
    provider: "quill",
    executable: "quill",
    status: {
      working: ["building"],
      waiting: [{ source: "confirm", flags: "i" }],
      idleAfterMs: 0,
      future: true,
    },
  }).profileOf("quill");
  expect(profile?.status?.working[0]?.test("BUILDING")).toBe(true);
  expect(profile?.status?.waiting[0]?.test("Confirm")).toBe(true);
  expect(profile?.status?.idleAfterMs).toBe(0);
  expect(profile?.status?.idle).toEqual([]);
  expect(profile?.warnings).toContain("status has an unknown key 'future'; ignored");
});

test("named input borders and unstyled placeholders can be changed without replacing the profile", () => {
  const profile = catalogWith({
    provider: "claude",
    inputBox: {
      rulePattern: { source: "^─{3,}(?: .+ ─+)?$", flags: "u", future: true },
      echoPattern: { source: "^\\[Pasted text #\\d+\\]$", flags: "u" },
      placeholderStyle: "pattern",
    },
  }).profileOf("claude");
  expect(profile?.inputBox?.rulePattern?.test("──── seatd-live-msg ─")).toBe(true);
  expect(profile?.inputBox?.rulePattern?.test("──────────────────")).toBe(true);
  expect(profile?.inputBox?.rulePattern?.test("a message ─")).toBe(false);
  expect(profile?.inputBox?.placeholderStyle).toBe("pattern");
  expect(profile?.inputBox?.echoPattern?.test("[Pasted text #1]")).toBe(true);
  expect(profile?.inputBox?.echoPattern?.test("not the pasted message")).toBe(false);
  expect(profile?.inputBox?.placeholder?.test('Try "how does a file work?"')).toBe(true);
  expect(profile?.warnings).toContain("inputBox.rulePattern has an unknown key 'future'; ignored");
});

test("a misspelled placeholder style is rejected", () => {
  const result = parseConfiguredProfiles(
    JSON.stringify([{ provider: "claude", inputBox: { placeholderStyle: "unrecognised" } }]),
  );
  expect(result).toMatchObject({
    ok: false,
    error: expect.stringContaining("inputBox.placeholderStyle must be 'dim' or 'pattern'"),
  });
});

test("the default status patterns match the observed current Claude terminal states", () => {
  const status = builtIn.profileOf("claude")?.status;
  expect(
    status?.waiting.some((pattern) => pattern.test("Quick safety check: Is this a project you trust?")),
  ).toBe(true);
  expect(status?.working.some((pattern) => pattern.test("✶ Gesticulating… (0s)"))).toBe(true);
  expect(status?.working.some((pattern) => pattern.test("* Gesticulating… (0s)"))).toBe(true);
  expect(status?.working.some((pattern) => pattern.test("✻ Churned for 1s · done 6:38 PM"))).toBe(false);
  expect(status?.idle.some((pattern) => pattern.test('❯ Try "how does <filepath> work?"'))).toBe(true);
  expect(status?.idle.some((pattern) => pattern.test("❯ "))).toBe(true);
});

test("a future option's value arity can be described by a partial profile patch", () => {
  const first = "019a2b3c-0000-7000-8000-00000000000a";
  const second = "019a2b3c-0000-7000-8000-00000000000b";
  const args = ["resume", "--future-value", first, second];
  const changed = catalogWith({
    provider: "codex",
    sessions: { grammar: { levels: { resume: { values: ["--future-value"] } } } },
  });
  expect(builtIn.profileOf("codex")?.sessions.sessionOfLaunch(args)).toBeUndefined();
  expect(changed.profileOf("codex")?.sessions.sessionOfLaunch(args)).toBe(second);
});
