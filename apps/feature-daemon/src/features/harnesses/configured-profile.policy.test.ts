import { describe, expect, test } from "bun:test";
import { parseConfiguredProfiles } from "./configured-profile.policy.ts";
import type { HarnessProfile } from "./harness.types.ts";

/** The escape character that starts a terminal control sequence. */
const LARGE_INDENT = 12;
const ENV_PREFIX = "$";
const ESCAPE = "\u001b";
/** The placeholder pattern QUILL's input box configures, as the profile reads it back. */
const TRY_PLACEHOLDER = /^Try ".*"$/u;

const QUILL = {
  provider: "quill",
  executable: "quill",
  sessions: {
    pin: ["--session", "{session}"],
    idFlags: ["--session", "--resume"],
    switches: ["--continue"],
    resume: ["--resume", "{session}"],
    continue: ["--continue"],
  },
  wakeText: "wake up — reply ok",
  endpointEnv: "QUILL_BASE_URL",
  inputBox: { rule: "─", prompt: "❯", indent: 2, placeholder: { source: '^Try ".*"$', flags: "u" } },
  dialogs: [[{ source: "Do you trust this folder\\?", flags: "i" }]],
  transcripts: {
    format: "processRecords" as const,
    recordsDir: ".quill/sessions",
    projectsDir: ".quill/projects",
  },
};

/** The one profile a list of one parses to, failing the test when it is refused. */
function parsedOne(profile: unknown): HarnessProfile {
  const parsed = parseConfiguredProfiles(JSON.stringify([profile]));
  if (!parsed.ok) {
    throw new Error(parsed.error);
  }
  const [only] = parsed.value;
  if (only === undefined) {
    throw new Error("no profile parsed");
  }
  return only;
}

describe("a configured profile describes a harness seatd has no profile for", () => {
  const quill = parsedOne(QUILL);

  test("its pin round-trips through a restart without duplicate session flags or a picker", () => {
    const start = quill.sessions.freshStart(["--fast"], () => "pin-1");
    expect(start).toEqual({ extraArgs: ["--fast", "--session", "pin-1"], runningSessionId: "pin-1" });
    expect(quill.sessions.argsKeptOnResume(start.extraArgs)).toEqual(["--fast"]);
    expect(quill.sessions.resume?.(start.runningSessionId)).toEqual({
      ok: true,
      value: ["--resume", "pin-1"],
    });
    expect(quill.sessions.resume?.(undefined)).toEqual({ ok: true, value: ["--continue"] });
  });

  test("with its input box and dialogs", () => {
    expect(quill.inputBox).toEqual({ ruleGlyph: "─", prompt: "❯", indent: 2, placeholder: TRY_PLACEHOLDER });
    expect(
      quill.heldPasteDialogs.map((dialog) => dialog.map((pattern) => [pattern.source, pattern.flags])),
    ).toEqual([[["Do you trust this folder\\?", "i"]]]);
  });
});

describe("a configured profile's optional parts", () => {
  test("a plain terminal has no implicit session, UI or wake, whether wake text is absent or null", () => {
    const bare = parsedOne({ provider: "quill", executable: "quill" });
    expect(parsedOne({ ...QUILL, wakeText: null }).wakeText).toBeUndefined();
    expect(bare.wakeText).toBeUndefined();
    expect(bare.sessions.resume).toBeUndefined();
    expect(bare.sessions.freshStart(["--x"], () => "never")).toEqual({
      extraArgs: ["--x"],
      runningSessionId: undefined,
    });
    expect([bare.endpointEnvKey, bare.inputBox, bare.transcripts]).toEqual([undefined, undefined, undefined]);
    expect(bare.heldPasteDialogs).toEqual([]);
  });

  test("one whose sessions are found in day folders and that resumes is asked which session a live seat runs", () => {
    const dayFolders = {
      format: "dayFolders" as const,
      roots: [".quill/sessions", ".quill/agents/*/sessions"],
    };
    const found = parsedOne({ ...QUILL, transcripts: dayFolders });
    const fromRecords = parsedOne(QUILL);
    expect(fromRecords.transcripts).toEqual(QUILL.transcripts);
    expect(found.transcripts).toEqual(dayFolders);
    expect(found.sessions.isRunningSessionAsked).toBe(true);
    expect(fromRecords.sessions.isRunningSessionAsked).toBe(false);
    expect(
      parsedOne({ ...QUILL, sessions: undefined, transcripts: dayFolders }).sessions.isRunningSessionAsked,
    ).toBe(false);
  });
});

// An invalid override must stop the list at its own index, even between two valid profiles.
function diagnostic(change: unknown): string {
  const profiles = [{ provider: "ink", executable: "ink" }, change, QUILL];
  const result = parseConfiguredProfiles(JSON.stringify(profiles));
  if (result.ok) {
    throw new Error("invalid middle profile accepted");
  }
  return result.error;
}

test("a malformed program or environment names the failing profile and field", () => {
  expect(diagnostic({ ...QUILL, provider: "-quill" })).toStartWith(
    "profile 2 (-quill): provider must be a plain name of at most 64 characters: letters, digits, '.', '_' and '-', starting with a letter or digit",
  );
  expect(diagnostic({ provider: "quill" })).toStartWith(
    "profile 2 (quill): executable must be a non-empty string",
  );
  expect(diagnostic({ ...QUILL, endpointEnv: "QUILL URL" })).toStartWith(
    "profile 2 (quill): endpointEnv must be an environment variable's name",
  );
});

test("pin and continue disagree about the session slot, and only a resumable profile may continue", () => {
  const invalid = (sessions: unknown): string => diagnostic({ ...QUILL, sessions });
  expect(invalid({ pin: ["--new"] })).toStartWith("profile 2 (quill): sessions.pin must hold {session}");
  expect(invalid({ ...QUILL.sessions, continue: ["--resume", "{session}"] })).toStartWith(
    "profile 2 (quill): sessions.continue must not hold {session}",
  );
  expect(invalid({ continue: ["--continue"] })).toStartWith(
    "profile 2 (quill): sessions.continue needs sessions.resume",
  );
  expect(invalid({ idFlags: ["session"] })).toStartWith(
    "profile 2 (quill): sessions.idFlags holds 'session', which is not a flag",
  );
});

test("a terminal control or a multi-glyph rule cannot become a configured prompt", () => {
  expect(diagnostic({ ...QUILL, wakeText: `wake${ESCAPE}[2J` })).toStartWith(
    "profile 2 (quill): wakeText must be a non-empty string with no control characters",
  );
  expect(diagnostic({ ...QUILL, inputBox: { rule: "──", prompt: ">" } })).toStartWith(
    "profile 2 (quill): inputBox.rule must be one glyph that is not a space",
  );
});

test("dialog matching needs a non-empty list of stateless, compilable patterns", () => {
  const invalid = (dialog: unknown[]): string => diagnostic({ ...QUILL, dialogs: [dialog] });
  expect(invalid([])).toStartWith("profile 2 (quill): dialogs[0] must be a non-empty list of patterns");
  expect(invalid([{ source: "trust", flags: "g" }])).toStartWith(
    "profile 2 (quill): dialogs[0][0].flags must be drawn once each from 'imsu'",
  );
  expect(invalid([{ source: "(unclosed" }])).toStartWith(
    "profile 2 (quill): dialogs[0][0] does not compile:",
  );
});

test("only a day-folder root accepts a wildcard, and only as a whole segment", () => {
  const reason = "may hold * only as a whole segment of a dayFolders root";
  const invalid = (transcripts: unknown): string => diagnostic({ ...QUILL, transcripts });
  expect(invalid({ ...QUILL.transcripts, projectsDir: ".quill/*" })).toStartWith(
    `profile 2 (quill): transcripts.projectsDir ${reason}`,
  );
  expect(invalid({ format: "dayFolders", roots: [".quill/agent-*"] })).toStartWith(
    `profile 2 (quill): transcripts.roots[0] ${reason}`,
  );
  expect(invalid({ format: "sqlite" })).toStartWith(
    "profile 2 (quill): transcripts.format must be 'processRecords', 'dayFolders' or 'sessionFiles'",
  );
});

test("registry roots cannot use the transcript environment expansion", () => {
  const sessionRegistry = { roots: [`${ENV_PREFIX}{HOME}/sessions`], sessionIdField: "sessionId" };
  expect(diagnostic({ ...QUILL, sessionRegistry })).toStartWith(
    "profile 2 (quill): sessionRegistry.roots[0] must not contain environment templates",
  );
});

test("unknown optional keys warn and are ignored throughout a profile", () => {
  const profile = parsedOne({
    ...QUILL,
    colour: "blue",
    inputBox: { ...QUILL.inputBox, future: true },
    sessions: { ...QUILL.sessions, futureFlag: true },
  });
  expect(profile.provider).toBe(QUILL.provider);
  expect(profile.wakeText).toBe(QUILL.wakeText);
  expect(profile.endpointEnvKey).toBe(QUILL.endpointEnv);
  expect(profile.sessions.freshStart(["--resume=known"], () => "new").runningSessionId).toBe("known");
  expect(profile.warnings).toEqual(
    expect.arrayContaining([
      "the profile has an unknown key 'colour'; ignored",
      "inputBox has an unknown key 'future'; ignored",
      "sessions has an unknown key 'futureFlag'; ignored",
    ]),
  );
});

test("program paths and larger UI indents remain profile data", () => {
  const profile = parsedOne({
    ...QUILL,
    executable: "/opt/new tool/quill",
    inputBox: { ...QUILL.inputBox, indent: LARGE_INDENT },
  });
  expect(profile.executable).toEqual({ kind: "bareName", name: "/opt/new tool/quill" });
  expect(profile.inputBox?.indent).toBe(LARGE_INDENT);
});
