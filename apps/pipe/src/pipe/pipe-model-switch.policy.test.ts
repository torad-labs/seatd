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

test("initialize and model requests remain distinct in either Desktop key order", () => {
  const init = '{"type":"control_request","request_id":"i1","request":{"subtype":"initialize"}}';
  const reordered = '{"request_id":"i1","type":"control_request","request":{"subtype":"initialize"}}';
  expect(isInitializeControlLine(init)).toBe(true);
  expect(isInitializeControlLine(reordered)).toBe(true);
  expect(modelOfControlLine(init)).toBeUndefined();
  const model = '{"request_id":"r1","type":"control_request","request":{"subtype":"set_model","model":"x"}}';
  expect(modelOfControlLine(model)).toBe("x");
  expect(
    modelOfControlLine(
      '{"type":"control_request","request_id":"r1","request":{"subtype":"set_model","model":"x"}}',
    ),
  ).toBe("x");
  expect(isInitializeControlLine(model)).toBe(false);
  expect(
    modelOfControlLine('{"request_id":"r1","type":"other","request":{"subtype":"set_model","model":"x"}}'),
  ).toBeUndefined();
  expect(
    modelOfControlLine('{"type":"control_request","request_id":"r2","request":{"subtype":"interrupt"}}'),
  ).toBeUndefined();
  expect(modelOfControlLine('{"type":"user","message":"set_model"}')).toBeUndefined();
  expect(modelOfControlLine("not json")).toBeUndefined();
});

test("a launch carrying the stand-in flag is already translating and recovers the plain program", () => {
  const initial = {
    executable: "/opt/splice/codex/claude",
    standInFlag: "--stands-in-for",
  };
  const plainArgs = ["--model", "old", "--resume", "s1", "--x"];
  const plainExecutable = "/opt/claude/claude";
  const separate = ["--codex", initial.standInFlag, plainExecutable, ...plainArgs];
  const attached = ["--codex", `${initial.standInFlag}=${plainExecutable}`, ...plainArgs];
  const expected = { isTranslating: true, plainExecutable, plainArgs };
  const recovered = initialProgramOf({ ...initial, args: separate });
  expect(recovered).toEqual(expected);
  expect(initialProgramOf({ ...initial, args: attached })).toEqual(expected);

  expect(
    initialProgramOf({ executable: plainExecutable, args: plainArgs, standInFlag: initial.standInFlag }),
  ).toEqual({
    ...expected,
    isTranslating: false,
  });
  const launch = recovered.plainArgs;
  expect(sessionIdOf(launch)).toBe("s1");
  expect(returnArgs(launch, "new", "s2")).toEqual(["--model", "new", "--resume=s2", "--x"]);
  const fresh = ["--session-id", "s2", "--x"];
  expect(sessionIdOf(fresh)).toBe("s2");
  expect(returnArgs(fresh, "new", "s1", { isFreshSession: true })).toEqual([
    "--session-id=s1",
    "--x",
    "--model=new",
  ]);
});

test("swapping away and back canonicalizes the session flag without rewriting unrelated words", () => {
  const options = ["--input-format", "stream-json"];
  expect(sessionIdOf(options)).toBeUndefined();
  expect(returnArgs(options, "one", undefined)).toEqual([...options, "--model=one"]);
  const fresh = returnArgs(options, "one", "s1", { isFreshSession: true });
  expect(fresh).toEqual([...options, "--session-id=s1", "--model=one"]);
  expect(sessionIdOf(fresh)).toBe("s1");
  const resumed = returnArgs(fresh, "two", "s2");
  expect(resumed).toEqual([...options, "--resume=s2", "--model=two"]);
  expect(sessionIdOf(resumed)).toBe("s2");
  expect(returnArgs(resumed, "one", "s1", { isFreshSession: true })).toEqual(fresh);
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
