import { expect, test } from "bun:test";
import { parseClaudeArgs } from "../acp/acp-args.policy.ts";
import {
  initialProgramOf,
  isInitializeControlLine,
  modelOfControlLine,
  returnArgs,
  sessionIdOf,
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

test("model selection and initialization are disjoint control requests regardless of key order", () => {
  for (const [line, model, init] of [
    [SET_MODEL, "claude-antigravity--gem-4-neon", false],
    [DESKTOP_SET_MODEL, "claude-fable-5-2", false],
    ['{"request_id":"r1","type":"other","request":{"subtype":"set_model","model":"x"}}', undefined, false],
    ['{"type":"control_request","request_id":"r2","request":{"subtype":"interrupt"}}', undefined, false],
    ['{"type":"user","message":"set_model"}', undefined, false],
    ["not json", undefined, false],
    [SET_MODEL.replace("claude-antigravity--gem-4-neon", "x"), "x", false],
    [SET_MODEL.replace("claude-antigravity--gem-4-neon", ""), undefined, false],
    ['{"request_id":"i1","type":"control_request","request":{"subtype":"initialize"}}', undefined, true],
    ['{"type":"control_request","request_id":"i1","request":{"subtype":"initialize"}}', undefined, true],
    [
      '{"request_id":"v1","type":"control_request","request":{"subtype":"get_binary_version"}}',
      undefined,
      false,
    ],
  ] as const) {
    expect([modelOfControlLine(line), isInitializeControlLine(line)], line).toEqual([model, init]);
  }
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

// A clear must use the same session the translator recorded the commands under.
test("the launcher and translator agree on the session in either spelling, with the last resume taking priority", () => {
  for (const [args, expected] of [
    [["--resume", "s1"], "s1"],
    [["--resume=s2"], "s2"],
    [["--session-id", "s3"], "s3"],
    [["--session-id=s4"], "s4"],
    [["--input-format", "stream-json"], undefined],
    [["--model=m", "--resume", "s1"], "s1"],
    [["--resume=s1", "--resume=s2"], "s2"],
    [["--session-id=s3", "--resume=s1"], "s1"],
    [["--resume=s1", "--session-id=s3"], "s1"],
    [["--model", "--resume", "s1", "--session-id=s3"], "s3"],
    [["--resume=s1", "--resume=", "--session-id=s3"], "s3"],
    [["--model=m"], undefined],
  ] as const) {
    const translator = parseClaudeArgs(args);
    expect(sessionIdOf(args), args.join(" ")).toBe(expected);
    expect(translator.resume ?? translator.sessionId, args.join(" ")).toBe(expected);
  }
});

test("returning to a session replaces both spellings of either selector, or appends the missing selector", () => {
  for (const original of [
    ["--resume=s1"],
    ["--resume=old"],
    ["--resume", "old"],
    ["--resume", "s1"],
    ["--session-id", "s1"],
    ["--session-id=s1"],
    ["--session-id", "old"],
  ]) {
    const args = [...original, "--x"];
    expect(returnArgs(args, "m", "s1"), args.join(" ")).toEqual(["--resume=s1", "--x", "--model=m"]);
    expect(returnArgs(args, "m", "s1", { isFreshSession: true }), args.join(" ")).toEqual([
      "--session-id=s1",
      "--x",
      "--model=m",
    ]);
  }
  expect(returnArgs(["--x"], "m", "s1")).toEqual(["--x", "--resume=s1", "--model=m"]);
  expect(returnArgs(["--x"], "m", "s1", { isFreshSession: true })).toEqual([
    "--x",
    "--session-id=s1",
    "--model=m",
  ]);
});

test("a replacement discards rewind flags only for a different session id", () => {
  for (const { spelling, checkpoint } of [
    { spelling: "joined", checkpoint: ["--resume-session-at=checkpoint", "--resume-drops-turn=discarded"] },
    {
      spelling: "separate",
      checkpoint: ["--resume-session-at", "checkpoint", "--resume-drops-turn", "discarded"],
    },
  ]) {
    const args = ["--resume=parent", "--fork-session", ...checkpoint, "--verbose"];
    expect(withResume(args, "fork"), spelling).toEqual(["--resume=fork", "--verbose"]);
    expect(withSessionId(args, "fresh"), spelling).toEqual(["--session-id=fresh", "--verbose"]);
    expect(withResume(args, "parent"), spelling).toEqual(args);
  }
});

test("a return preserves model flag spelling with or without a session, and appends it if absent", () => {
  expect(returnArgs(["--model", "old", "--x"], "new", undefined)).toEqual(["--model", "new", "--x"]);
  expect(returnArgs(["--model=old", "--x"], "new", undefined)).toEqual(["--model=new", "--x"]);
  expect(returnArgs(["--x"], "new", undefined)).toEqual(["--x", "--model=new"]);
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
