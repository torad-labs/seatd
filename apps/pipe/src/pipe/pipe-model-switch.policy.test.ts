import { expect, test } from "bun:test";
import { parseClaudeArgs } from "../acp/acp-args.policy.ts";
import {
  initialProgramOf,
  isInitializeControlLine,
  modelOfControlLine,
  returnArgs,
  sessionIdOf,
  withModel,
  withResume,
  withSessionId,
} from "./pipe-model-switch.policy.ts";

/*
 * The model switch's decisions (32-pipe-seats.md section 2.1): what a control line asks, which program the chosen
 * model belongs to, recognizing a launch that started on the translator, and the argv either side starts by.
 */

const SET_MODEL =
  '{"type":"control_request","request_id":"r1","request":{"subtype":"set_model","model":"claude-antigravity--gem-4-neon"}}';
const DESKTOP_SET_MODEL =
  '{"request_id":"r1","type":"control_request","request":{"subtype":"set_model","model":"claude-fable-5-2"}}';

test("a set_model control line names its model regardless of key order, and any other line names none", () => {
  expect(modelOfControlLine(SET_MODEL)).toBe("claude-antigravity--gem-4-neon");
  expect(modelOfControlLine(DESKTOP_SET_MODEL)).toBe("claude-fable-5-2");
  expect(
    modelOfControlLine('{"request_id":"r1","type":"other","request":{"subtype":"set_model","model":"x"}}'),
  ).toBeUndefined();
  expect(
    modelOfControlLine('{"type":"control_request","request_id":"r2","request":{"subtype":"interrupt"}}'),
  ).toBeUndefined();
  expect(modelOfControlLine('{"type":"user","message":"set_model"}')).toBeUndefined();
  expect(modelOfControlLine("not json")).toBeUndefined();
});

test("recognizes initialize control requests in either key order", () => {
  expect(
    isInitializeControlLine(
      '{"request_id":"i1","type":"control_request","request":{"subtype":"initialize"}}',
    ),
  ).toBe(true);
  expect(
    isInitializeControlLine(
      '{"type":"control_request","request_id":"i1","request":{"subtype":"initialize"}}',
    ),
  ).toBe(true);
  expect(
    isInitializeControlLine(
      '{"request_id":"v1","type":"control_request","request":{"subtype":"get_binary_version"}}',
    ),
  ).toBe(false);
  expect(isInitializeControlLine(DESKTOP_SET_MODEL)).toBe(false);
});

test("a launch carrying the stand-in flag is already translating and recovers the plain program", () => {
  expect(
    initialProgramOf({
      executable: "/opt/splice/gemini/claude",
      args: ["--acp", "--stands-in-for=/opt/claude/claude", "--model=claude-antigravity--gem-4-argon"],
      standInFlag: "--stands-in-for",
    }),
  ).toEqual({
    isTranslating: true,
    plainExecutable: "/opt/claude/claude",
    plainArgs: ["--model=claude-antigravity--gem-4-argon"],
  });
  expect(
    initialProgramOf({
      executable: "/opt/splice/codex/claude",
      args: ["--codex", "--stands-in-for", "/opt/claude/claude", "--resume", "plain-session"],
      standInFlag: "--stands-in-for",
    }),
  ).toEqual({
    isTranslating: true,
    plainExecutable: "/opt/claude/claude",
    plainArgs: ["--resume", "plain-session"],
  });
  expect(
    initialProgramOf({
      executable: "/opt/claude/claude",
      args: ["--model=claude-sonnet-4-6"],
      standInFlag: "--stands-in-for",
    }),
  ).toEqual({
    isTranslating: false,
    plainExecutable: "/opt/claude/claude",
    plainArgs: ["--model=claude-sonnet-4-6"],
  });
});

test("the model is replaced in the launch's spelling or appended when none was given", () => {
  expect(withModel(["--model", "old", "--x"], "new")).toEqual(["--model", "new", "--x"]);
  expect(withModel(["--model=old", "--x"], "new")).toEqual(["--model=new", "--x"]);
  expect(withModel(["--x"], "new")).toEqual(["--x", "--model=new"]);
});

test("the session a launch runs is its --resume or --session-id value in either spelling", () => {
  expect(sessionIdOf(["--resume", "s1"])).toBe("s1");
  expect(sessionIdOf(["--resume=s2"])).toBe("s2");
  expect(sessionIdOf(["--session-id", "s3"])).toBe("s3");
  expect(sessionIdOf(["--session-id=s4"])).toBe("s4");
  expect(sessionIdOf(["--input-format", "stream-json"])).toBeUndefined();
});

/*
 * The launcher hands a session on at a clear by the id it reads here, and the translator it started recorded its
 * commands under the id it read for itself. Read two ways, the clear would hand on another session's commands, or none.
 */
test.each([
  { label: "one resume", args: ["--model=m", "--resume", "s1"] },
  { label: "two different resumes", args: ["--resume=s1", "--resume=s2"] },
  { label: "a session id before a resume", args: ["--session-id=s3", "--resume=s1"] },
  { label: "a resume before a session id", args: ["--resume=s1", "--session-id=s3"] },
  { label: "a resume that is another flag's value", args: ["--model", "--resume", "s1", "--session-id=s3"] },
  { label: "a resume said blank after it was said", args: ["--resume=s1", "--resume=", "--session-id=s3"] },
  { label: "no session", args: ["--model=m"] },
])("the launcher reads the session of a launch given $label as the translator it starts does", ({ args }) => {
  const translator = parseClaudeArgs(args);
  expect(sessionIdOf(args)).toBe(translator.resume ?? translator.sessionId);
});

test("of two different resumes the launch runs the last, as `claude` reads a flag given twice", () => {
  expect(sessionIdOf(["--resume=s1", "--resume=s2"])).toBe("s2");
});

test("resuming updates --resume, turns --session-id into --resume, or appends --resume", () => {
  expect(withResume(["--resume=s1", "--x"], "s1")).toEqual(["--resume=s1", "--x"]);
  expect(withResume(["--resume=old", "--x"], "s1")).toEqual(["--resume=s1", "--x"]);
  expect(withResume(["--resume", "old", "--x"], "s1")).toEqual(["--resume=s1", "--x"]);
  expect(withResume(["--session-id", "s1", "--x"], "s1")).toEqual(["--resume=s1", "--x"]);
  expect(withResume(["--session-id=s1", "--x"], "s1")).toEqual(["--resume=s1", "--x"]);
  expect(withResume(["--x"], "s1")).toEqual(["--x", "--resume=s1"]);
});

test.each([
  { spelling: "joined", checkpoint: ["--resume-session-at=checkpoint", "--resume-drops-turn=discarded"] },
  {
    spelling: "separate",
    checkpoint: ["--resume-session-at", "checkpoint", "--resume-drops-turn", "discarded"],
  },
])("a replacement never replays the $spelling rewind on a new id", ({ checkpoint }) => {
  const args = ["--resume=parent", "--fork-session", ...checkpoint, "--verbose"];
  expect(withResume(args, "fork")).toEqual(["--resume=fork", "--verbose"]);
  expect(withSessionId(args, "fresh")).toEqual(["--session-id=fresh", "--verbose"]);
  expect(withResume(args, "parent")).toEqual(args);
});

test("withSessionId updates --session-id, replaces --resume, or appends --session-id for fresh zero-turn swaps", () => {
  expect(withSessionId(["--session-id=s1", "--x"], "s1")).toEqual(["--session-id=s1", "--x"]);
  expect(withSessionId(["--session-id", "old", "--x"], "s1")).toEqual(["--session-id=s1", "--x"]);
  expect(withSessionId(["--resume", "s1", "--x"], "s1")).toEqual(["--session-id=s1", "--x"]);
  expect(withSessionId(["--resume=s1", "--x"], "s1")).toEqual(["--session-id=s1", "--x"]);
  expect(withSessionId(["--x"], "s1")).toEqual(["--x", "--session-id=s1"]);
});

test("returnArgs updates the model and ensures --resume or --session-id when a session id is known", () => {
  expect(returnArgs(["--model", "old", "--resume=s1"], "new", "s1")).toEqual([
    "--model",
    "new",
    "--resume=s1",
  ]);
  expect(returnArgs(["--model", "old"], "new", "s1")).toEqual(["--model", "new", "--resume=s1"]);
  expect(returnArgs(["--model=old"], "new", "s1", { isFreshSession: true })).toEqual([
    "--model=new",
    "--session-id=s1",
  ]);
  expect(returnArgs(["--model=old"], "new", undefined)).toEqual(["--model=new"]);
});
