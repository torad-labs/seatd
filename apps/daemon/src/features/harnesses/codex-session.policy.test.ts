import { describe, expect, test } from "bun:test";
import { CODEX_PROFILE } from "./codex.policy.ts";

const SESSION = "019a2b3c-0000-7000-8000-00000000000a";

const sessions: typeof CODEX_PROFILE.sessions = CODEX_PROFILE.sessions;

/**
 * Each way a codex launch can choose its session, read as codex-cli 0.159.1 reads its command line on
 * this machine, and the session the process runs, which binds it (16-provider-profiles.md section 4.1).
 */
interface SessionRow {
  readonly args: readonly string[];
  readonly session: string | undefined;
  readonly why: string;
}
const SESSION_ROWS: readonly SessionRow[] = [
  { args: ["-C", "/srv/checkout", "--model", "gpt-5"], session: undefined, why: "a fresh start" },
  {
    args: ["-C", "/srv/checkout", "exec", "resume", SESSION],
    session: SESSION,
    why: "the root's own directory before exec resume",
  },
  {
    args: ["exec", "-C", "/srv/checkout", "resume", SESSION],
    session: SESSION,
    why: "exec's own root before resume",
  },
  { args: ["e", "resume", SESSION], session: SESSION, why: "exec's alias" },
  { args: ["resume", SESSION], session: SESSION, why: "the interactive resume" },
  { args: ["resume", SESSION, "carry on"], session: SESSION, why: "a prompt after the id" },
  {
    args: ["--model", "gpt-5", "resume", SESSION],
    session: SESSION,
    why: "a root option's value before resume",
  },
  {
    args: ["-p", "fork", "resume", SESSION],
    session: SESSION,
    why: "fork as a profile's value, not a subcommand",
  },
  {
    args: ["-p", "resume", "fork", SESSION],
    session: undefined,
    why: "resume as a profile's value, then a fork",
  },
  { args: ["hello", "resume", SESSION, "carry on"], session: SESSION, why: "resume after the root's prompt" },
  { args: ["exec", "hello", "resume", SESSION], session: SESSION, why: "resume after exec's prompt" },
  {
    args: ["hello", "exec", "work", "resume", SESSION, "carry on"],
    session: SESSION,
    why: "a prompt each at the root, after exec and after the id",
  },
  {
    args: ["exec", "resume", "-m", "gpt-5", SESSION],
    session: SESSION,
    why: "exec resume's own option before the id",
  },
  { args: ["exec", "resume", "-i", "a.png", SESSION], session: SESSION, why: "exec resume takes one image" },
  {
    args: ["resume", "-i", "a.png", SESSION],
    session: undefined,
    why: "the interactive resume takes every word as an image",
  },
  { args: ["-i", "exec", "resume", SESSION], session: undefined, why: "every word after -i is an image" },
  {
    args: ["-i", "a.png", "b.png", "-m", "gpt-5", "resume", SESSION],
    session: SESSION,
    why: "a flag ends a list of two images",
  },
  {
    args: ["--image", "a.png", "exec", "resume", SESSION],
    session: undefined,
    why: "--image takes every word too",
  },
  { args: ["exec", "-i", "a.png", "resume", SESSION], session: undefined, why: "exec's -i takes every word" },
  { args: ["-ia.png", "exec", "resume", SESSION], session: SESSION, why: "an attached image takes no word" },
  {
    args: ["--image=a.png", "exec", "resume", SESSION],
    session: SESSION,
    why: "an image after = takes no word",
  },
  { args: ["resume", "--", SESSION], session: SESSION, why: "the id after --" },
  { args: ["--", "resume", SESSION], session: undefined, why: "resume after -- is the prompt" },
  { args: ["exec", "resume", "--last"], session: undefined, why: "the most recent session, unnamed" },
  { args: ["--yolo", "exec", "resume", SESSION], session: SESSION, why: "the root's alias of the bypass" },
  {
    args: ["--not-so-yolo", "resume", SESSION],
    session: SESSION,
    why: "the root's alias of approve-for-me",
  },
  {
    args: ["exec", "--experimental-json", "resume", SESSION],
    session: SESSION,
    why: "exec's alias of --json",
  },
  {
    args: ["exec", "resume", "--yolo", "--experimental-json", SESSION],
    session: SESSION,
    why: "the aliases exec resume takes as globals",
  },
  {
    args: ["exec", "resume", "--approve-for-me", SESSION],
    session: undefined,
    why: "an unknown option could consume the session word; the launch remains allowed",
  },
  {
    args: ["exec", "resume", "-C", "/srv/checkout", SESSION],
    session: undefined,
    why: "exec resume refuses a root too",
  },
  {
    args: ["-m", "-", "--oss", "resume", SESSION],
    session: SESSION,
    why: "- is a value, and a switch takes none",
  },
  { args: ["-m", "--oss", "resume", SESSION], session: undefined, why: "a value missing" },
  { args: ["--oss=true", "resume", SESSION], session: undefined, why: "a value given to a switch" },
  { args: ["--unknown=1", "resume", SESSION], session: SESSION, why: "an unknown option with a value" },
  { args: ["hello", "world", "resume", SESSION], session: undefined, why: "a second prompt at the root" },
  {
    args: ["exec", "resume", SESSION, "carry on", "extra"],
    session: undefined,
    why: "a third word after resume",
  },
  {
    args: ["hello", "exec", "work", "resume", SESSION, "carry on", "extra"],
    session: undefined,
    why: "a third word after resume, with a prompt at the root and after exec",
  },
  { args: ["resume", "--", SESSION, "--last"], session: SESSION, why: "--last after -- is the prompt" },
  { args: ["exec", "resume", SESSION, "--help"], session: undefined, why: "help after the id" },
  { args: ["execpolicy", "resume", SESSION], session: undefined, why: "a hidden subcommand's words" },
  { args: ["resume"], session: undefined, why: "the picker" },
  { args: ["fork", SESSION], session: undefined, why: "a fork begins a session of its own" },
  { args: ["exec", "fork", SESSION], session: undefined, why: "exec's fork too" },
  { args: ["exec", "resume", "my-thread"], session: undefined, why: "a thread's name, not a session id" },
  { args: ["review", "resume", SESSION], session: undefined, why: "another subcommand's words" },
  { args: ["a", "resume", SESSION], session: undefined, why: "apply's alias" },
  {
    args: ["--unknown", "exec", "resume", SESSION],
    session: undefined,
    why: "an unknown option could consume the subcommand word",
  },
  {
    args: ["exec", "resume", "--unknown", SESSION],
    session: undefined,
    why: "an unknown option could consume the id of exec's resume",
  },
  {
    args: ["resume", "--future-value", SESSION, "019a2b3c-0000-7000-8000-00000000000b"],
    session: undefined,
    why: "a future option could consume the first UUID, so neither UUID is claimed",
  },
  {
    args: ["exec", "resume", SESSION, "--unknown"],
    session: SESSION,
    why: "an option this reading does not know, after the id",
  },
];
const UUID_ROWS: readonly SessionRow[] = [
  { args: ["exec", "resume", SESSION.toUpperCase()], session: SESSION, why: "an upper-case id" },
  {
    args: ["exec", "resume", `{${SESSION.toUpperCase()}}`],
    session: SESSION,
    why: "a braced id, in upper case",
  },
  { args: ["exec", "resume", `urn:uuid:${SESSION}`], session: SESSION, why: "an id as a URN" },
  {
    args: ["exec", "resume", `urn:uuid:${SESSION.toUpperCase()}`],
    session: SESSION,
    why: "a URN's hex digits in upper case",
  },
  {
    args: ["exec", "resume", `URN:UUID:${SESSION}`],
    session: undefined,
    why: "an upper-case URN prefix, which uuid's parser refuses, so a thread's name",
  },
  { args: ["resume", `Urn:uuid:${SESSION}`], session: undefined, why: "a URN prefix in mixed case" },
  { args: ["exec", "resume", SESSION.replaceAll("-", "")], session: SESSION, why: "an id with no hyphens" },
  {
    args: ["exec", "resume", SESSION.replaceAll("-", "").toUpperCase()],
    session: SESSION,
    why: "an id with no hyphens, in upper case",
  },
  {
    args: ["exec", "resume", `{${SESSION.replaceAll("-", "")}}`],
    session: undefined,
    why: "braces around an id with no hyphens",
  },
  {
    args: ["exec", "resume", `urn:uuid:${SESSION.replaceAll("-", "")}`],
    session: undefined,
    why: "a URN of an id with no hyphens",
  },
  {
    args: ["exec", "resume", `{urn:uuid:${SESSION}}`],
    session: undefined,
    why: "braces around a URN",
  },
  { args: ["exec", "resume", ` ${SESSION}`], session: undefined, why: "a space before the id" },
];

/** `--last` makes the id a prompt, and in a `--worktree` codex may begin anew, wherever either stands around the id. */
function selectorRows(): readonly SessionRow[] {
  const rows: SessionRow[] = [];
  const tail = [SESSION, "prompt"];
  for (const selector of ["--last", "--worktree"]) {
    for (const prefix of [["resume"], ["exec", "resume"]]) {
      for (let at = 0; at <= tail.length; at += 1) {
        const args = [...prefix, ...tail.slice(0, at), selector, ...tail.slice(at)];
        rows.push({ args, session: undefined, why: args.join(" ") });
      }
    }
  }
  return rows;
}

describe("the session a codex launch runs", () => {
  test("only an unambiguous resume of a UUID, in a spelling codex accepts, names the running session", () => {
    for (const row of [...SESSION_ROWS, ...selectorRows(), ...UUID_ROWS]) {
      expect(sessions.sessionOfLaunch(row.args), row.why).toBe(row.session);
    }
  });

  test("the daemon resumes interactively without losing the declared options or binding a fresh start", () => {
    const declared = ["-C", "/srv/checkout", "--model", "gpt-5", "-c", "model_reasoning_effort=high"];
    expect(sessions.sessionOfLaunch(declared)).toBeUndefined();
    const resume = sessions.resume?.(SESSION);
    expect(resume).toEqual({ ok: true, value: ["resume", SESSION] });
    if (resume?.ok !== true) {
      throw new Error("codex refused a resume by id");
    }
    const kept = sessions.argsKeptOnResume(declared);
    expect(kept).toEqual(declared);
    expect(sessions.sessionOfLaunch([...kept, ...resume.value])).toBe(SESSION);
  });
});
