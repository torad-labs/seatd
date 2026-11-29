import { describe, expect, test } from "bun:test";
import { CODEX_PROFILE } from "./codex.policy.ts";

const START_DIR = "/home/m/start";
const CODEX = "/usr/local/bin/codex";

/** Each way a codex launch can name, or fail to name, its working root, and where it is judged to work. */
const ROWS: readonly {
  readonly args: readonly string[];
  readonly workDir: string | undefined;
  readonly why: string;
}[] = [
  { args: [], workDir: START_DIR, why: "no root named: where it started" },
  {
    args: ["-m", "gpt-5", "-c", "model_reasoning_effort=high"],
    workDir: START_DIR,
    why: "other flags",
  },
  { args: ["-C", "/srv/checkout"], workDir: "/srv/checkout", why: "-C with its value next" },
  { args: ["-C/srv/checkout"], workDir: "/srv/checkout", why: "-C with its value attached" },
  { args: ["-C=/srv/checkout"], workDir: "/srv/checkout", why: "-C with its value after =" },
  { args: ["--cd", "/srv/checkout"], workDir: "/srv/checkout", why: "--cd with its value next" },
  { args: ["--cd=/srv/checkout"], workDir: "/srv/checkout", why: "--cd with its value after =" },
  {
    args: ["-C", "checkout"],
    workDir: `${START_DIR}/checkout`,
    why: "a relative root, from where it started",
  },
  {
    args: ["--cd=../checkout"],
    workDir: `${START_DIR}/../checkout`,
    why: "a relative root through ..",
  },
  {
    args: ["-C", "/srv/checkout", "exec", "resume", "earlier-session"],
    workDir: "/srv/checkout",
    why: "a root before exec resume carries into it",
  },
  {
    args: ["exec", "-C", "/srv/checkout", "resume", "earlier-session"],
    workDir: "/srv/checkout",
    why: "a root given to the subcommand",
  },
  {
    args: ["-C", "/srv/checkout", "exec", "--cd=/srv/checkout"],
    workDir: "/srv/checkout",
    why: "the root and the subcommand naming one directory",
  },
  {
    args: ["-C", "/srv/checkout", "exec", "--cd=/srv/other"],
    workDir: undefined,
    why: "the root and the subcommand naming two directories",
  },
  { args: ["--worktree"], workDir: undefined, why: "a managed worktree, at a path the launch does not name" },
  { args: ["-C", "/srv/checkout", "--worktree"], workDir: undefined, why: "a worktree of a named root" },
  { args: ["exec", "--worktree=x"], workDir: undefined, why: "--worktree in a spelling codex refuses" },
  { args: ["-C"], workDir: undefined, why: "-C given last, naming nothing" },
  { args: ["--cd", "--model", "gpt-5"], workDir: undefined, why: "--cd followed by another flag" },
  { args: ["--cd="], workDir: undefined, why: "--cd= naming the empty path" },
  { args: ["-C", "~/checkout"], workDir: undefined, why: "a root under ~, which codex reads two ways" },
  {
    args: ["--dangerously-bypass-approvals-and-sandbox", "exec", "resume", "earlier-session"],
    workDir: START_DIR,
    why: "a resume the daemon builds, after the declared arguments",
  },
  { args: ["e", "fork", "earlier-session"], workDir: START_DIR, why: "exec's alias, forking" },
  { args: ["resume", "earlier-session"], workDir: undefined, why: "an interactive resume, which may move" },
  {
    args: ["--profile", "e", "fork", "existing-session"],
    workDir: undefined,
    why: "a profile named e, then an interactive fork",
  },
  {
    args: ["--profile", "exec", "fork", "existing-session"],
    workDir: undefined,
    why: "a profile named exec, then an interactive fork",
  },
  {
    args: ["-p", "e", "fork", "existing-session"],
    workDir: undefined,
    why: "-p naming a profile e, then a fork",
  },
  {
    args: ["-p", "exec", "resume", "existing-session"],
    workDir: undefined,
    why: "-p naming exec, then a resume",
  },
  { args: ["-pe", "fork", "existing-session"], workDir: undefined, why: "-p with e attached, then a fork" },
  { args: ["--profile=e", "fork", "existing-session"], workDir: undefined, why: "--profile=e, then a fork" },
  { args: ["-m", "e", "-c", "exec", "fork"], workDir: undefined, why: "two option values, then a fork" },
  {
    args: ["--image=a.png", "fork", "existing-session"],
    workDir: undefined,
    why: "an attached image, then a fork",
  },
  { args: ["hello", "fork", "existing-session"], workDir: undefined, why: "a fork after the prompt" },
  {
    args: ["--unknown-option", "exec", "resume", "existing-session"],
    workDir: undefined,
    why: "an option this reading does not know, before a resume",
  },
  {
    args: ["-i", "a.png", "b.png", "fork", "existing-session"],
    workDir: START_DIR,
    why: "images given apart take the words after them, fork among them",
  },
  {
    args: ["--unknown-option", "-m", "gpt-5"],
    workDir: START_DIR,
    why: "an option this reading does not know, with no resume or fork after it",
  },
  {
    args: ["-m", "gpt-5", "-c", "model_reasoning_effort=high", "exec", "resume", "existing-session"],
    workDir: START_DIR,
    why: "option values, then exec resume",
  },
  {
    args: ["-p", "e", "exec", "fork", "existing-session"],
    workDir: START_DIR,
    why: "a profile e, then exec",
  },
  {
    args: ["-p", "e", "e", "fork", "existing-session"],
    workDir: START_DIR,
    why: "a profile e, then e",
  },
  { args: ["fork", "--last"], workDir: undefined, why: "an interactive fork, which may move" },
  {
    args: ["fork", "earlier-session", "-C", "/srv/checkout"],
    workDir: "/srv/checkout",
    why: "an interactive fork told its root",
  },
  {
    args: ["exec", "--", "-C", "/srv/checkout"],
    workDir: START_DIR,
    why: "-C after --, which is not a flag",
  },
  { args: ["--cdx=/srv/checkout"], workDir: START_DIR, why: "a flag codex does not take" },
];

describe("where a codex launch works", () => {
  for (const row of ROWS) {
    test(`a codex launch with ${JSON.stringify(row.args)}: ${row.why}`, () => {
      expect(CODEX_PROFILE.workDirOf({ executable: CODEX, workDir: START_DIR, args: row.args })).toBe(
        row.workDir,
      );
    });
  }

  test("a start directory written with a trailing slash names the same root", () => {
    expect(
      CODEX_PROFILE.workDirOf({ executable: CODEX, workDir: "/home/m/start/", args: ["-C", "checkout"] }),
    ).toBe(`${START_DIR}/checkout`);
  });
});

describe("a codex seat's sessions", () => {
  const { sessions } = CODEX_PROFILE;

  test("a fresh start keeps its declared arguments and knows no session until its rollout is found", () => {
    expect(sessions.freshStart(["--model", "gpt-5"], () => "never-asked")).toEqual({
      extraArgs: ["--model", "gpt-5"],
      runningSessionId: undefined,
    });
  });

  for (const args of [
    ["--future-switch"],
    ["--future-value", "01a13432-bddb-7501-9a6b-1221e5206dcc"],
    ["--future-value=01a13432-bddb-7501-9a6b-1221e5206dcc"],
  ]) {
    test(`fresh and resumed launches preserve unknown arguments ${JSON.stringify(args)}`, () => {
      expect(sessions.freshStart(args, () => "unused").extraArgs).toEqual(args);
      expect(sessions.argsKeptOnResume(args)).toEqual(args);
    });
  }

  test("a resume keeps every declared argument and continues the session by id", () => {
    expect(sessions.argsKeptOnResume(["-C", "/srv/checkout"])).toEqual(["-C", "/srv/checkout"]);
    // The interactive `codex resume <id>`, never the headless `codex exec resume`.
    expect(sessions.resume?.("abc-123")).toEqual({ ok: true, value: ["resume", "abc-123"] });
  });

  test("a resume with no id, or a blank one, would only open the picker and is refused", () => {
    for (const sessionId of [undefined, "", "   "]) {
      expect(sessions.resume?.(sessionId)).toEqual({
        ok: false,
        error: "picker-only resume is not automatable",
      });
    }
  });

  test("a restart of a live seat asks which session it runs, since its start pinned none", () => {
    expect(sessions.isRunningSessionAsked).toBe(true);
  });
});
