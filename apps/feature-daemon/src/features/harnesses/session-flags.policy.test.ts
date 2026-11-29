import { describe, expect, test } from "bun:test";
import { type SessionFlags, sessionsFromFlags } from "./session-flags.policy.ts";

const PIN = "00000000-0000-4000-8000-000000000001";

/** A harness that pins with `--session`, resumes with `--resume`, and continues with `--continue`. */
const QUILL: SessionFlags = {
  pin: ["--session", "{session}"],
  idFlags: ["--session", "--resume"],
  switches: ["--continue"],
  resume: ["--resume", "{session}"],
  continueArgs: ["--continue"],
  isRunningSessionAsked: false,
};
const sessions = sessionsFromFlags(QUILL);

describe("a fresh start of a harness described by exact flags", () => {
  const rows: readonly {
    readonly name: string;
    readonly declared: readonly string[];
    readonly extraArgs: readonly string[];
    readonly runningSessionId: string | undefined;
  }[] = [
    {
      name: "is pinned after its declared arguments, and runs the pin",
      declared: ["--model", "big"],
      extraArgs: ["--model", "big", "--session", PIN],
      runningSessionId: PIN,
    },
    {
      name: "declared with an id flag and its value next keeps the choice and runs that id",
      declared: ["--resume", "chosen"],
      extraArgs: ["--resume", "chosen"],
      runningSessionId: "chosen",
    },
    {
      name: "declared with an id flag inline keeps the choice and runs that id",
      declared: ["--session=chosen"],
      extraArgs: ["--session=chosen"],
      runningSessionId: "chosen",
    },
    {
      name: "declared with a switch keeps the choice and runs no session the daemon can name",
      declared: ["--continue", "a prompt"],
      extraArgs: ["--continue", "a prompt"],
      runningSessionId: undefined,
    },
    {
      name: "declared with an id flag followed by another flag names no id",
      declared: ["--resume", "--verbose"],
      extraArgs: ["--resume", "--verbose"],
      runningSessionId: undefined,
    },
    {
      name: "an argument that only starts like a flag's name is not the flag",
      declared: ["--sessions-dir", "/tmp/s"],
      extraArgs: ["--sessions-dir", "/tmp/s", "--session", PIN],
      runningSessionId: PIN,
    },
  ];
  for (const row of rows) {
    test(`${row.name}`, () => {
      expect(sessions.freshStart(row.declared, () => PIN)).toEqual({
        extraArgs: row.extraArgs,
        runningSessionId: row.runningSessionId,
      });
    });
  }

  test("a harness with no pin starts with its declared arguments and asks for no id", () => {
    const unpinned = sessionsFromFlags({ ...QUILL, pin: undefined });
    expect(
      unpinned.freshStart(["--verbose"], () => {
        throw new Error("no id is minted without a pin");
      }),
    ).toEqual({ extraArgs: ["--verbose"], runningSessionId: undefined });
  });
});

describe("a resume of a harness described by exact flags", () => {
  test("drops every session choice, with its value, and keeps the rest in order", () => {
    const declared = [
      "--verbose",
      "--session",
      PIN,
      "--resume=old",
      "--continue",
      "prompt",
      "--model",
      "big",
    ];
    const before = [...declared];
    expect(sessions.argsKeptOnResume(declared)).toEqual(["--verbose", "prompt", "--model", "big"]);
    expect(declared).toEqual(before);
  });

  test("an id flag followed by a flag takes no value, so the flag stays", () => {
    expect(sessions.argsKeptOnResume(["--resume", "--verbose"])).toEqual(["--verbose"]);
  });

  test("puts the id into its resume template", () => {
    expect(sessions.resume?.("abc")).toEqual({ ok: true, value: ["--resume", "abc"] });
  });

  test("with no id continues with its continue template", () => {
    expect(sessions.resume?.(undefined)).toEqual({ ok: true, value: ["--continue"] });
  });

  test("with no id and no continue template is refused as picker-only", () => {
    const noContinue = sessionsFromFlags({ ...QUILL, continueArgs: undefined });
    expect(noContinue.resume?.("  ")).toEqual({ ok: false, error: "picker-only resume is not automatable" });
  });

  test("with no resume template the harness never resumes", () => {
    expect(sessionsFromFlags({ ...QUILL, resume: undefined }).resume).toBeUndefined();
  });

  test("the session the declared arguments name is the first id flag's value", () => {
    expect(sessions.declaredSession(["--continue", "--session", "one", "--resume", "two"])).toBe("one");
    expect(sessions.declaredSession(["--session="])).toBe("");
    expect(sessions.declaredSession(["--continue"])).toBeUndefined();
  });
});

interface LaunchRow {
  readonly name: string;
  readonly launched: readonly string[];
  readonly session: string | undefined;
}

const LAUNCH_ROWS: readonly LaunchRow[] = [
  {
    name: "a fresh start ending with the pin it was given",
    launched: ["--verbose", "--session", PIN],
    session: PIN,
  },
  { name: "a resume ending with its template", launched: ["--verbose", "--resume", "abc"], session: "abc" },
  {
    name: "a session flag among the declared arguments",
    launched: ["--session", "one", "--verbose"],
    session: "one",
  },
  { name: "an id flag with its value inline", launched: ["--resume=abc"], session: "abc" },
  {
    name: "a resume template whose id is followed by a flag names none",
    launched: ["--resume", "--verbose"],
    session: undefined,
  },
  { name: "a blank id names none", launched: ["--session="], session: undefined },
  {
    name: "a switch chooses a session the arguments do not name",
    launched: ["--continue"],
    session: undefined,
  },
  {
    name: "a switch beside an id leaves none sure",
    launched: ["--resume", "abc", "--continue"],
    session: undefined,
  },
  { name: "a launch with no session choice names none", launched: ["--verbose"], session: undefined },
];

describe("the session a launch of a harness described by exact flags runs", () => {
  for (const row of LAUNCH_ROWS) {
    test(`${row.name}`, () => {
      expect(sessions.sessionOfLaunch(row.launched)).toBe(row.session);
    });
  }
});

describe("the session a launch reads from a template whose id sits inside an argument", () => {
  test("a template's id may sit inside an argument, between the template's own text", () => {
    const wrapped = sessionsFromFlags({
      ...QUILL,
      idFlags: [],
      switches: [],
      resume: ["resume", "id:{session}."],
    });
    expect(wrapped.sessionOfLaunch(["--verbose", "resume", "id:abc."])).toBe("abc");
    expect(wrapped.sessionOfLaunch(["resume", "id:."])).toBeUndefined();
    expect(wrapped.sessionOfLaunch(["resume", "abc"])).toBeUndefined();
  });

  test("a template naming the id twice inside one argument names it only when both agree", () => {
    const twice = sessionsFromFlags({
      ...QUILL,
      idFlags: [],
      switches: [],
      resume: ["resume", "id:{session}:{session}"],
    });
    expect(twice.sessionOfLaunch(["resume", "id:abc:abc"])).toBe("abc");
    expect(twice.sessionOfLaunch(["resume", "id:abc:xyz"])).toBeUndefined();
    expect(twice.sessionOfLaunch(["resume", "id::"])).toBeUndefined();
  });
});

describe("the session a launch made from a template reads back", () => {
  test("a launch made from any template reads back the session it was made with", () => {
    const templates: readonly (readonly string[])[] = [
      ["--resume", "{session}"],
      ["resume", "id:{session}:{session}"],
      ["{session}{session}"],
      ["--on={session}", "--log", "/var/{session}.log"],
    ];
    for (const template of templates) {
      const configured = sessionsFromFlags({
        ...QUILL,
        idFlags: [],
        switches: [],
        resume: template,
        pin: template,
      });
      const resumed = configured.resume?.("abc-1");
      const fresh = configured.freshStart(["--verbose"], () => "def-2");
      if (resumed?.ok !== true) {
        throw new Error("the template did not resume");
      }
      expect(configured.sessionOfLaunch(["--verbose", ...resumed.value])).toBe("abc-1");
      expect(configured.sessionOfLaunch(fresh.extraArgs)).toBe("def-2");
    }
  });

  test("a template naming the id twice names it only when both agree", () => {
    const twice = sessionsFromFlags({
      ...QUILL,
      idFlags: [],
      switches: [],
      resume: ["{session}", "again:{session}"],
    });
    expect(twice.sessionOfLaunch(["abc", "again:abc"])).toBe("abc");
    expect(twice.sessionOfLaunch(["abc", "again:xyz"])).toBeUndefined();
  });
});
