import { describe, expect, test } from "bun:test";
import { builtInProfileOf } from "./configured-profile.policy.ts";

const START_DIR = "/home/m/start";
const CODEX = "/usr/local/bin/codex";
const CHECKOUT = "/srv/checkout";

/** Each way a codex launch can name, or fail to name, its working root, and where it is judged to work. */
interface RootRow {
  readonly args: readonly string[];
  readonly workDir: string | undefined;
  readonly why: string;
}

/** Each spelling of the root agrees on either side of `exec`, and never wins by position over one that differs. */
const SPELLING_ROWS: readonly RootRow[] = [
  ["-C", CHECKOUT],
  [`-C${CHECKOUT}`],
  [`-C=${CHECKOUT}`],
  ["--cd", CHECKOUT],
  [`--cd=${CHECKOUT}`],
].flatMap((root) => {
  const spelling = root.join(" ");
  return [
    { args: root, workDir: CHECKOUT, why: spelling },
    {
      args: ["exec", ...root, "resume", "earlier-session"],
      workDir: CHECKOUT,
      why: `${spelling} given to exec`,
    },
    {
      args: [...root, "exec", `--cd=${CHECKOUT}`],
      workDir: CHECKOUT,
      why: `${spelling}, then the same directory given to exec`,
    },
    {
      args: [...root, "exec", "--cd=/srv/other"],
      workDir: undefined,
      why: `${spelling}, then another directory given to exec`,
    },
  ];
});
const ROOT_ROWS: readonly RootRow[] = [
  { args: [], workDir: START_DIR, why: "no root named: where it started" },
  {
    args: ["-m", "gpt-5", "-c", "model_reasoning_effort=high"],
    workDir: START_DIR,
    why: "other flags",
  },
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
    args: ["-C", CHECKOUT, "exec", "resume", "earlier-session"],
    workDir: CHECKOUT,
    why: "a root before exec resume carries into it",
  },
  { args: ["--worktree"], workDir: undefined, why: "a managed worktree, at a path the launch does not name" },
  { args: ["-C", CHECKOUT, "--worktree"], workDir: undefined, why: "a worktree of a named root" },
  { args: ["exec", "--worktree=x"], workDir: undefined, why: "--worktree in a spelling codex refuses" },
  { args: ["-C"], workDir: undefined, why: "-C given last, naming nothing" },
  { args: ["--cd", "--model", "gpt-5"], workDir: undefined, why: "--cd followed by another flag" },
  { args: ["--cd="], workDir: undefined, why: "--cd= naming the empty path" },
  { args: ["-C", "~/checkout"], workDir: undefined, why: "a root under ~, which codex reads two ways" },
];
const SESSION_ROWS: readonly RootRow[] = [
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
    args: ["--image=a.png", "fork", "existing-session", "-C", CHECKOUT],
    workDir: CHECKOUT,
    why: "an attached image, then a fork told its root",
  },
  {
    args: ["hello", "fork", "existing-session", "-C", CHECKOUT],
    workDir: CHECKOUT,
    why: "a fork after the prompt, told its root",
  },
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
    args: ["fork", "earlier-session", "-C", CHECKOUT],
    workDir: CHECKOUT,
    why: "an interactive fork told its root",
  },
  {
    args: ["exec", "--", "-C", CHECKOUT],
    workDir: START_DIR,
    why: "-C after --, which is not a flag",
  },
  { args: ["--cdx=/srv/checkout"], workDir: START_DIR, why: "a flag codex does not take" },
];

test("the working root must be unambiguous after directory options, session selection and option values", () => {
  for (const row of [...SPELLING_ROWS, ...ROOT_ROWS, ...SESSION_ROWS]) {
    for (const workDir of [START_DIR, `${START_DIR}/`]) {
      let expected = row.workDir;
      if (expected === START_DIR) {
        expected = workDir;
      }
      expect(
        builtInProfileOf("codex").workDirOf({ executable: CODEX, workDir, args: row.args }),
        `${row.why} from ${workDir}`,
      ).toBe(expected);
    }
  }
});

describe("a codex seat's sessions", () => {
  const { sessions } = builtInProfileOf("codex");
  test("unmodified declared flags survive a fresh start and a restart that must ask for the live session", () => {
    for (const args of [
      ["--model", "gpt-5"],
      ["-C", CHECKOUT],
      ["--future-switch"],
      ["--future-value", "01a13432-bddb-7501-9a6b-1221e5206dcc"],
      ["--future-value=01a13432-bddb-7501-9a6b-1221e5206dcc"],
    ]) {
      const why = JSON.stringify(args);
      expect(
        sessions.freshStart([...args], () => "unused"),
        why,
      ).toEqual({ extraArgs: args, runningSessionId: undefined });
      expect(sessions.argsKeptOnResume([...args]), why).toEqual(args);
    }
    expect(sessions.isRunningSessionAsked).toBe(true);
  });
  test("resume is interactive by id and never opens a picker for a missing or blank id", () => {
    expect(sessions.resume?.("abc-123")).toEqual({ ok: true, value: ["resume", "abc-123"] });
    for (const id of [undefined, "", "   "]) {
      expect(sessions.resume?.(id), String(id)).toEqual({
        ok: false,
        error: "picker-only resume is not automatable",
      });
    }
  });
});
