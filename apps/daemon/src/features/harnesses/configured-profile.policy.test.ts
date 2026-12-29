import { describe, expect, test } from "bun:test";
import type { Result } from "#kernel/result.ts";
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

/** The error of a parse, or "" for one that succeeded. */
function errorTextOf(parsed: Result<readonly HarnessProfile[], string>): string {
  if (parsed.ok) {
    return "";
  }
  return parsed.error;
}

/** Why a list is refused whose middle profile is this one, between two that are usable. */
function refusalOf(profile: unknown): string {
  const parsed = parseConfiguredProfiles(
    JSON.stringify([{ provider: "ink", executable: "ink" }, profile, QUILL]),
  );
  if (parsed.ok) {
    throw new Error("the profile was accepted");
  }
  return parsed.error;
}

describe("a configured profile describes a harness seatd has no profile for", () => {
  const quill = parsedOne(QUILL);

  test("its program, input box and dialogs read as given, and it works in its starting directory", () => {
    expect(quill.provider).toBe("quill");
    expect(quill.executable).toEqual({ kind: "bareName", name: "quill" });
    expect(quill.workDirOf({ executable: "/usr/bin/quill", workDir: "/srv/w", args: ["-C", "/x"] })).toBe(
      "/srv/w",
    );
    expect(quill.inputBox).toEqual({ ruleGlyph: "─", prompt: "❯", indent: 2, placeholder: TRY_PLACEHOLDER });
    expect(
      quill.heldPasteDialogs.map((dialog) => dialog.map((pattern) => [pattern.source, pattern.flags])),
    ).toEqual([[["Do you trust this folder\\?", "i"]]]);
  });

  test("its pin round-trips through a restart without duplicate session flags or a picker", () => {
    const start = quill.sessions.freshStart(["--fast"], () => "pin-1");
    expect(start).toEqual({ extraArgs: ["--fast", "--session", "pin-1"], runningSessionId: "pin-1" });
    expect(quill.sessions.argsKeptOnResume(start.extraArgs)).toEqual(["--fast"]);
    expect(quill.sessions.argsKeptOnResume(["--session", "pin-1", "--fast"])).toEqual(["--fast"]);
    expect(quill.sessions.resume?.(start.runningSessionId)).toEqual({
      ok: true,
      value: ["--resume", "pin-1"],
    });
    expect(quill.sessions.resume?.(undefined)).toEqual({ ok: true, value: ["--continue"] });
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

interface RefusalRow {
  readonly name: string;
  readonly profile: unknown;
  readonly refusal: string;
}

const REFUSAL_ROWS: readonly RefusalRow[] = [
  {
    name: "a provider that reads as a flag",
    profile: { ...QUILL, provider: "-quill" },
    refusal:
      "profile 2 (-quill): provider must be a plain name of at most 64 characters: letters, digits, '.', '_' and '-', starting with a letter or digit",
  },
  {
    name: "a profile with no program",
    profile: { provider: "quill" },
    refusal: "profile 2 (quill): executable must be a non-empty string",
  },
  {
    name: "a pin that names no session",
    profile: { ...QUILL, sessions: { pin: ["--new"] } },
    refusal: "profile 2 (quill): sessions.pin must hold {session}",
  },
  {
    name: "a continue that names one",
    profile: { ...QUILL, sessions: { ...QUILL.sessions, continue: ["--resume", "{session}"] } },
    refusal: "profile 2 (quill): sessions.continue must not hold {session}",
  },
  {
    name: "a continue with no resume",
    profile: { ...QUILL, sessions: { continue: ["--continue"] } },
    refusal: "profile 2 (quill): sessions.continue needs sessions.resume",
  },
  {
    name: "an id flag that is not a flag",
    profile: { ...QUILL, sessions: { idFlags: ["session"] } },
    refusal: "profile 2 (quill): sessions.idFlags holds 'session', which is not a flag",
  },
  {
    name: "a grammar whose levels are a list",
    profile: { ...QUILL, sessions: { grammar: { levels: [] } } },
    refusal: "profile 2 (quill): sessions.grammar.levels must be an object",
  },
  {
    name: "a grammar with no levels",
    profile: { ...QUILL, sessions: { grammar: { resumeSubcommand: "resume" } } },
    refusal: "profile 2 (quill): sessions.grammar.levels must be an object",
  },
  {
    name: "a wake text with a control character",
    profile: { ...QUILL, wakeText: `wake${ESCAPE}[2J` },
    refusal: "profile 2 (quill): wakeText must be a non-empty string with no control characters",
  },
  {
    name: "an endpoint variable that is not a name",
    profile: { ...QUILL, endpointEnv: "QUILL URL" },
    refusal: "profile 2 (quill): endpointEnv must be an environment variable's name",
  },
  {
    name: "a box rule of more than one glyph",
    profile: { ...QUILL, inputBox: { rule: "──", prompt: ">" } },
    refusal: "profile 2 (quill): inputBox.rule must be one glyph that is not a space",
  },
  {
    name: "a pattern that remembers where it matched",
    profile: { ...QUILL, dialogs: [[{ source: "trust", flags: "g" }]] },
    refusal: "profile 2 (quill): dialogs[0][0].flags must be drawn once each from 'imsu'",
  },
  {
    name: "a pattern that does not compile",
    profile: { ...QUILL, dialogs: [[{ source: "(unclosed" }]] },
    refusal: "profile 2 (quill): dialogs[0][0] does not compile:",
  },
  {
    name: "an empty dialog, which would always show",
    profile: { ...QUILL, dialogs: [[]] },
    refusal: "profile 2 (quill): dialogs[0] must be a non-empty list of patterns",
  },
  {
    name: "a wildcard in a processRecords folder",
    profile: { ...QUILL, transcripts: { ...QUILL.transcripts, projectsDir: ".quill/*" } },
    refusal:
      "profile 2 (quill): transcripts.projectsDir may hold * only as a whole segment of a dayFolders root",
  },
  {
    name: "a wildcard inside a segment",
    profile: { ...QUILL, transcripts: { format: "dayFolders", roots: [".quill/agent-*"] } },
    refusal:
      "profile 2 (quill): transcripts.roots[0] may hold * only as a whole segment of a dayFolders root",
  },
  {
    name: "a transcript format the daemon does not read",
    profile: { ...QUILL, transcripts: { format: "sqlite" } },
    refusal: "profile 2 (quill): transcripts.format must be 'processRecords', 'dayFolders' or 'sessionFiles'",
  },
  {
    name: "an environment template in a session registry root",
    profile: {
      ...QUILL,
      sessionRegistry: { roots: [`${ENV_PREFIX}{HOME}/sessions`], sessionIdField: "sessionId" },
    },
    refusal: "profile 2 (quill): sessionRegistry.roots[0] must not contain environment templates",
  },
];

describe("a configured profile the daemon cannot use is refused, naming where", () => {
  test("unusable settings identify the profile and exact field, even between two usable profiles", () => {
    for (const row of REFUSAL_ROWS) {
      expect(refusalOf(row.profile), row.name).toStartWith(row.refusal);
    }
  });

  test("the configuration must be a JSON list; refusals identify the offending item", () => {
    expect(parseConfiguredProfiles("[]")).toEqual({ ok: true, value: [] });
    expect(errorTextOf(parseConfiguredProfiles("[{"))).toStartWith("is not JSON:");
    expect(parseConfiguredProfiles('{"provider":"quill"}')).toEqual({
      ok: false,
      error: "must be a JSON list of profiles",
    });
    const parsed = parseConfiguredProfiles(JSON.stringify([QUILL, { provider: "ink" }]));
    expect(errorTextOf(parsed)).toStartWith("profile 2 (ink): executable must be a non-empty string");
  });
});

test("unknown optional keys warn and are ignored throughout a profile", () => {
  const profile = parsedOne({
    ...QUILL,
    executable: "/opt/new tool/quill",
    colour: "blue",
    inputBox: { ...QUILL.inputBox, indent: LARGE_INDENT, future: true },
    sessions: { ...QUILL.sessions, futureFlag: true },
  });
  expect(profile.provider).toBe(QUILL.provider);
  expect(profile.wakeText).toBe(QUILL.wakeText);
  expect(profile.endpointEnvKey).toBe(QUILL.endpointEnv);
  expect(profile.sessions.freshStart(["--resume=known"], () => "new").runningSessionId).toBe("known");
  expect(profile.executable).toEqual({ kind: "bareName", name: "/opt/new tool/quill" });
  expect(profile.inputBox?.indent).toBe(LARGE_INDENT);
  expect(profile.warnings).toEqual(
    expect.arrayContaining([
      "the profile has an unknown key 'colour'; ignored",
      "inputBox has an unknown key 'future'; ignored",
      "sessions has an unknown key 'futureFlag'; ignored",
    ]),
  );
});

test("session option arity changes through a recursive JSON patch", () => {
  const session = "019a2b3c-0000-7000-8000-00000000000a";
  const profile = parsedOne({
    provider: "codex",
    sessions: { grammar: { levels: { root: { values: ["--future-value"] } } } },
  });
  expect(profile.sessions.sessionOfLaunch(["--future-value", "resume", "exec", "resume", session])).toBe(
    session,
  );
});
