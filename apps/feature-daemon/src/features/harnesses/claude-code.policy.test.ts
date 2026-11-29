import { describe, expect, test } from "bun:test";
import { CLAUDE_CODE_PROFILE } from "./claude-code.policy.ts";
import { CODEX_PROFILE } from "./codex.policy.ts";
import type { HarnessProfile } from "./harness.types.ts";
import { OPENCLAW_PROFILE } from "./openclaw.policy.ts";

const PIN = "00000000-0000-4000-8000-000000000001";

interface PinRow {
  readonly name: string;
  readonly profile: HarnessProfile;
  readonly extraArgs: readonly string[];
  readonly expected: {
    readonly extraArgs: readonly string[];
    readonly runningSessionId: string | undefined;
  };
}

const ROWS: readonly PinRow[] = [
  {
    name: "a claude seat is pinned to a new session after its declared arguments, and runs it",
    profile: CLAUDE_CODE_PROFILE,
    extraArgs: ["--model", "opus"],
    expected: {
      extraArgs: ["--model", "opus", "--session-id", PIN],
      runningSessionId: PIN,
    },
  },
  {
    name: "a claude seat with no declared arguments is pinned too",
    profile: CLAUDE_CODE_PROFILE,
    extraArgs: [],
    expected: { extraArgs: ["--session-id", PIN], runningSessionId: PIN },
  },
  ...["--session-id", "--resume", "-r"].map((flag) => ({
    name: `a claude seat declared with ${flag} keeps the operator's choice, is not pinned, and runs the id named`,
    profile: CLAUDE_CODE_PROFILE,
    extraArgs: ["--verbose", flag, "chosen"],
    expected: {
      extraArgs: ["--verbose", flag, "chosen"],
      runningSessionId: "chosen",
    },
  })),
  ...["--continue", "-c"].map((flag) => ({
    name: `a claude seat declared with ${flag} keeps the operator's choice and runs no session the daemon can name`,
    profile: CLAUDE_CODE_PROFILE,
    extraArgs: ["--verbose", flag, "a prompt"],
    expected: {
      extraArgs: ["--verbose", flag, "a prompt"],
      runningSessionId: undefined,
    },
  })),
  ...["--session-id=chosen", "--resume=chosen"].map((arg) => ({
    name: `a claude seat declared with ${arg} keeps the operator's choice, is not pinned, and runs the id named`,
    profile: CLAUDE_CODE_PROFILE,
    extraArgs: [arg],
    expected: { extraArgs: [arg], runningSessionId: "chosen" },
  })),
  {
    name: "-r with its id attached keeps the operator's choice, is not pinned, and runs the id named",
    profile: CLAUDE_CODE_PROFILE,
    extraArgs: ["--verbose", "-rchosen"],
    expected: { extraArgs: ["--verbose", "-rchosen"], runningSessionId: "chosen" },
  },
  {
    name: "-r=id is not pinned either, and runs the id claude's parser reads, the = included",
    profile: CLAUDE_CODE_PROFILE,
    extraArgs: ["-r=chosen"],
    expected: { extraArgs: ["-r=chosen"], runningSessionId: "=chosen" },
  },
  {
    name: "an inline session flag with an empty value still chooses, so nothing is pinned, and names the empty id",
    profile: CLAUDE_CODE_PROFILE,
    extraArgs: ["--session-id="],
    expected: { extraArgs: ["--session-id="], runningSessionId: "" },
  },
  {
    name: "-r with no id opens claude's picker, so no session is known",
    profile: CLAUDE_CODE_PROFILE,
    extraArgs: ["-r", "--verbose"],
    expected: { extraArgs: ["-r", "--verbose"], runningSessionId: undefined },
  },
  {
    name: "a resume that forks runs under a new id only claude knows",
    profile: CLAUDE_CODE_PROFILE,
    extraArgs: ["--resume", "chosen", "--fork-session"],
    expected: {
      extraArgs: ["--resume", "chosen", "--fork-session"],
      runningSessionId: undefined,
    },
  },
  {
    name: "an argument that only contains a session flag's name is not one",
    profile: CLAUDE_CODE_PROFILE,
    extraArgs: ["--append-system-prompt=see --resume docs"],
    expected: {
      extraArgs: ["--append-system-prompt=see --resume docs", "--session-id", PIN],
      runningSessionId: PIN,
    },
  },
  ...[CODEX_PROFILE, OPENCLAW_PROFILE].map((profile) => ({
    name: `a ${profile.provider} seat starts with its declared arguments as they are, and no session is known yet`,
    profile,
    extraArgs: ["--flag"],
    expected: { extraArgs: ["--flag"], runningSessionId: undefined },
  })),
];

describe("a fresh start pins a claude seat to its own session", () => {
  for (const row of ROWS) {
    test(`${row.name}`, () => {
      expect(row.profile.sessions.freshStart(row.extraArgs, () => PIN)).toEqual(row.expected);
    });
  }
});

interface DropRow {
  readonly name: string;
  readonly declared: readonly string[];
  readonly kept: readonly string[];
}

const DROP_ROWS: readonly DropRow[] = [
  {
    name: "--session-id and its id go, the other flags stay in their order",
    declared: ["--verbose", "--session-id", PIN, "--model", "opus"],
    kept: ["--verbose", "--model", "opus"],
  },
  {
    name: "--resume and -r go with their ids",
    declared: ["--resume", "one", "--verbose", "-r", "two"],
    kept: ["--verbose"],
  },
  {
    name: "the inline forms go whole",
    declared: [`--session-id=${PIN}`, "--verbose", "--resume=one", "--continue=yes", "--fork-session=yes"],
    kept: ["--verbose"],
  },
  {
    name: "-r with its id attached goes",
    declared: ["-rone", "--verbose", "-r=two"],
    kept: ["--verbose"],
  },
  {
    name: "-c, --continue and --fork-session go and take no value, so a prompt after one stays",
    declared: ["-c", "a prompt", "--continue", "--fork-session", "another"],
    kept: ["a prompt", "another"],
  },
  {
    name: "--resume or -r with no id, which opens the picker, takes no flag after it as its id",
    declared: ["-r", "--verbose", "--resume", "-c"],
    kept: ["--verbose"],
  },
  {
    name: "--resume or -r at the end has no id to take",
    declared: ["--verbose", "--resume"],
    kept: ["--verbose"],
  },
  {
    name: "an argument that only contains a session flag's name stays",
    declared: ["--append-system-prompt=see --resume docs", "--resume-notes", "--session-idle"],
    kept: ["--append-system-prompt=see --resume docs", "--resume-notes", "--session-idle"],
  },
  { name: "no declared arguments leave none", declared: [], kept: [] },
];

describe("a claude seat's declared arguments, without the flags that choose its conversation", () => {
  for (const row of DROP_ROWS) {
    test(`${row.name}`, () => {
      const declared = [...row.declared];
      expect(CLAUDE_CODE_PROFILE.sessions.argsKeptOnResume(row.declared)).toEqual(row.kept);
      // The declared list is read, never changed.
      expect(row.declared).toEqual(declared);
    });
  }
});

describe("the session a claude seat's declared arguments name", () => {
  const rows: readonly { readonly declared: readonly string[]; readonly session: string | undefined }[] = [
    { declared: ["--session-id", "chosen"], session: "chosen" },
    { declared: ["--resume=chosen"], session: "chosen" },
    { declared: ["-rchosen"], session: "chosen" },
    { declared: ["--session-id="], session: "" },
    { declared: ["-c"], session: undefined },
    { declared: ["-r", "--verbose"], session: undefined },
    { declared: ["--resume", "chosen", "--fork-session"], session: undefined },
    { declared: ["--verbose"], session: undefined },
  ];
  for (const row of rows) {
    test(`${JSON.stringify(row.declared)} names ${JSON.stringify(row.session)}`, () => {
      expect(CLAUDE_CODE_PROFILE.sessions.declaredSession(row.declared)).toBe(row.session);
    });
  }
});

describe("the session a claude launch runs", () => {
  const rows: readonly { readonly launched: readonly string[]; readonly session: string | undefined }[] = [
    { launched: ["--verbose", "--session-id", "pinned"], session: "pinned" },
    { launched: ["--verbose", "--resume", "continued"], session: "continued" },
    { launched: ["--resume", "continued", "--fork-session"], session: undefined },
    { launched: ["--session-id="], session: undefined },
    { launched: ["-c"], session: undefined },
    { launched: ["--verbose"], session: undefined },
  ];
  for (const row of rows) {
    test(`${JSON.stringify(row.launched)} runs ${JSON.stringify(row.session)}`, () => {
      expect(CLAUDE_CODE_PROFILE.sessions.sessionOfLaunch(row.launched)).toBe(row.session);
    });
  }
});

describe("a claude seat's resume", () => {
  const { resume } = CLAUDE_CODE_PROFILE.sessions;

  test("continues the session it is given by id", () => {
    expect(resume?.("sess-123")).toEqual({ ok: true, value: ["--resume", "sess-123"] });
  });

  test("with no id, or a blank one, continues the newest conversation in its folder", () => {
    for (const sessionId of [undefined, "", "   "]) {
      expect(resume?.(sessionId)).toEqual({ ok: true, value: ["-c"] });
    }
  });

  test("is not asked which session a live seat runs before a restart, since its start pinned one", () => {
    expect(CLAUDE_CODE_PROFILE.sessions.isRunningSessionAsked).toBe(false);
  });
});
