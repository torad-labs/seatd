import { expect, test } from "bun:test";
import { parseClaudeArgs } from "./acp-args.policy.ts";
import { sessionSelectorsOf } from "./acp-claude-flags.policy.ts";

/*
 * What a launch's arguments say of its session, for the launcher and the translator alike. A row read wrongly here
 * lets a translator go on with a session it was not plainly told of, and so show and stop that session's commands.
 */

const NONE = {
  resume: undefined,
  sessionId: undefined,
  isResumeContested: false,
  isResumeUnusable: false,
  isFork: false,
};

test.each([
  { label: "no session flag", args: ["--input-format", "stream-json"], says: NONE },
  { label: "a resume", args: ["--resume", "s-1"], says: { ...NONE, resume: "s-1" } },
  { label: "a resume in the other spelling", args: ["--resume=s-1"], says: { ...NONE, resume: "s-1" } },
  { label: "a session begun", args: ["--session-id=s-2"], says: { ...NONE, sessionId: "s-2" } },
  {
    label: "the same resume said twice",
    args: ["--resume=s-1", "--resume", "s-1"],
    says: { ...NONE, resume: "s-1" },
  },
  {
    label: "two different resumes",
    args: ["--resume=s-1", "--resume=s-9"],
    says: { ...NONE, resume: "s-9", isResumeContested: true },
  },
  {
    label: "a resume said blank and then said",
    args: ["--resume=", "--resume=s-1"],
    says: { ...NONE, resume: "s-1", isResumeContested: true, isResumeUnusable: true },
  },
  // A resume given no session it names was still given: it is told apart from one that was left out.
  { label: "a resume given empty", args: ["--resume="], says: { ...NONE, isResumeUnusable: true } },
  { label: "a resume given blank", args: ["--resume", "  "], says: { ...NONE, isResumeUnusable: true } },
  {
    label: "a resume with nothing after it",
    args: ["--session-id", "s-2", "--resume"],
    says: { ...NONE, sessionId: "s-2", isResumeUnusable: true },
  },
  {
    label: "a resume and then one with nothing after it",
    args: ["--resume", "s-1", "--resume"],
    says: { ...NONE, isResumeContested: true, isResumeUnusable: true },
  },
  {
    label: "a session begun with nothing after it, which names none and is no resume",
    args: ["--resume", "s-1", "--session-id"],
    says: { ...NONE, resume: "s-1" },
  },
  {
    label: "a fork with the id of the session it begins",
    args: ["--resume", "s-1", "--fork-session", "--session-id", "s-3"],
    says: { ...NONE, resume: "s-1", sessionId: "s-3", isFork: true },
  },
  {
    // The word after a flag that takes a value is that flag's value, whatever it looks like.
    label: "a resume that is another flag's value",
    args: ["--model", "--resume", "s-1"],
    says: NONE,
  },
])("a launch given $label says $says", ({ args, says }) => {
  expect(sessionSelectorsOf(args)).toEqual(says);
});

test("the translator runs the session these name: what it parses for itself is this very reading", () => {
  const args = ["--resume=s-1", "--session-id=s-3", "--resume=s-9"];
  const { resume, sessionId } = sessionSelectorsOf(args);
  expect({ resume, sessionId }).toEqual({ resume: "s-9", sessionId: "s-3" });
  expect(parseClaudeArgs(args)).toMatchObject({ resume, sessionId });
});
