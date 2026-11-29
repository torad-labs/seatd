import { describe, expect, test } from "bun:test";
import { guardFrame } from "./frame-guard.ts";

type Frame = Parameters<typeof guardFrame>[0];
type Violation = Extract<ReturnType<typeof guardFrame>, { ok: false }>["error"];

/** Nesting far past the depth cap of 64, which the guard must refuse without overflowing its stack. */
const DEPTH_BOMB_LEVELS = 10_000;
const ONE_PAST_THE_DEPTH_CAP = 65;
const AT_THE_DEPTH_CAP = 64;
const BENIGN_DEPTH = 12;
/** The node budget is 100,000 visited nodes. */
const OVER_THE_NODE_BUDGET = 110_000;
const INSIDE_THE_NODE_BUDGET = 90_000;

/** `levels` nested arrays, the innermost empty. The deepest node sits at `levels` under the root. */
function nestedArrays(levels: number): Frame {
  let node: Frame = [];
  for (let built = 1; built < levels; built += 1) {
    node = [node];
  }
  return node;
}

function wideArray(width: number): Frame {
  return Array.from({ length: width }, () => 1);
}

interface RefusedRow {
  readonly name: string;
  readonly frame: Frame;
  readonly violation: Violation;
}

interface AcceptedRow {
  readonly name: string;
  readonly frame: Frame;
}

const refused: readonly RefusedRow[] = [
  { name: "a null payload", frame: null, violation: "notAnObject" },
  { name: "an array payload", frame: [{ verb: "write" }], violation: "notAnObject" },
  { name: "a number payload", frame: 7, violation: "notAnObject" },
  { name: "a string payload", frame: '{"verb":"write"}', violation: "notAnObject" },
  { name: "a boolean payload", frame: true, violation: "notAnObject" },

  {
    name: "an empty object, which is neither a request nor a reply",
    frame: {},
    violation: "neitherVerbNorOk",
  },
  { name: "an unknown verb", frame: { verb: "rm" }, violation: "unknownVerb" },
  { name: "a verb that is not a string", frame: { verb: 7 }, violation: "unknownVerb" },
  { name: "a verb that is an object", frame: { verb: { name: "write" } }, violation: "unknownVerb" },
  {
    name: "a verb spelled with different case, since the set is exact",
    frame: { verb: "Write" },
    violation: "unknownVerb",
  },
  {
    name: "a null verb, which reads as absent and leaves no reply either",
    frame: { verb: null },
    violation: "neitherVerbNorOk",
  },

  { name: "args that are an array", frame: { verb: "write", args: [] }, violation: "argsNotAnObject" },
  { name: "args that are a string", frame: { verb: "write", args: "seat" }, violation: "argsNotAnObject" },
  { name: "args that are a number", frame: { verb: "write", args: 1 }, violation: "argsNotAnObject" },

  {
    name: "a depth bomb inside the label map, which the budget still counts",
    frame: { verb: "spawn", args: { labels: { deep: nestedArrays(DEPTH_BOMB_LEVELS) } } },
    violation: "depthExceeded",
  },

  {
    name: "nesting one level past the depth cap",
    frame: { verb: "write", deep: nestedArrays(ONE_PAST_THE_DEPTH_CAP) },
    violation: "depthExceeded",
  },
  {
    name: "a depth bomb in args",
    frame: { verb: "write", args: { deep: nestedArrays(DEPTH_BOMB_LEVELS) } },
    violation: "depthExceeded",
  },
  {
    name: "a depth bomb under a shell-risk key, which has its own budget",
    frame: { verb: "spawn", args: { extraArgs: nestedArrays(DEPTH_BOMB_LEVELS) } },
    violation: "depthExceeded",
  },
  {
    name: "a frame of more nodes than the budget allows",
    frame: { verb: "write", wide: wideArray(OVER_THE_NODE_BUDGET) },
    violation: "nodeBudgetExceeded",
  },

  { name: "an ok that is a number", frame: { ok: 1 }, violation: "neitherVerbNorOk" },
  { name: "an ok that is a string", frame: { ok: "true" }, violation: "neitherVerbNorOk" },
  { name: "an ok that is null, which reads as absent", frame: { ok: null }, violation: "neitherVerbNorOk" },
  { name: "a refusal with no error code", frame: { ok: false }, violation: "unknownErrorCode" },
  {
    name: "a refusal with a code outside the taxonomy",
    frame: { ok: false, error: "TIMEOUT", reason: "slow" },
    violation: "unknownErrorCode",
  },
  {
    name: "a refusal whose error is not a string",
    frame: { ok: false, error: 500, reason: "slow" },
    violation: "unknownErrorCode",
  },
];

const accepted: readonly AcceptedRow[] = [
  { name: "a top-level argv", frame: { verb: "spawn", argv: ["sh"] } },
  { name: "argv inside args", frame: { verb: "spawn", args: { argv: ["sh"] } } },
  {
    name: "args-as-shell",
    frame: { verb: "spawn", args: { "args-as-shell": true } },
  },
  { name: "cmd", frame: { verb: "spawn", args: { cmd: "sh" } } },
  { name: "exec", frame: { verb: "spawn", args: { exec: "sh" } } },
  {
    name: "a forbidden key nested under a benign one",
    frame: { verb: "spawn", args: { env: { nested: { cmd: "sh" } } } },
  },
  {
    name: "a forbidden key inside an array element",
    frame: { verb: "spawn", args: { entries: [{ exec: "sh" }] } },
  },

  {
    name: "a pipe in extraArgs",
    frame: { verb: "spawn", args: { extraArgs: ["a|b"] } },
  },
  {
    name: "two ampersands in extraArgs",
    frame: { verb: "spawn", args: { extraArgs: ["a&&b"] } },
  },
  {
    name: "a semicolon in extraArgs",
    frame: { verb: "spawn", args: { extraArgs: ["a;b"] } },
  },
  {
    name: "a backtick in extraArgs",
    frame: { verb: "spawn", args: { extraArgs: ["a`b"] } },
  },
  {
    name: "a command substitution in extraArgs",
    frame: { verb: "spawn", args: { extraArgs: ["a$(b)"] } },
  },
  {
    name: "a newline in extraArgs",
    frame: { verb: "spawn", args: { extraArgs: ["a\nb"] } },
  },
  {
    name: "a carriage return in extraArgs",
    frame: { verb: "spawn", args: { extraArgs: ["a\rb"] } },
  },
  {
    name: "an output redirect in extraArgs",
    frame: { verb: "spawn", args: { extraArgs: ["a>b"] } },
  },
  {
    name: "an input redirect in extraArgs",
    frame: { verb: "spawn", args: { extraArgs: ["a<b"] } },
  },
  {
    name: "a single ampersand in extraArgs",
    frame: { verb: "spawn", args: { extraArgs: ["a&b"] } },
  },
  {
    name: "a metacharacter in tmuxPath",
    frame: { verb: "spawn", args: { tmuxPath: "/usr/bin/tmux; rm -rf /" } },
  },
  {
    name: "a metacharacter in a shell-risk value that is a bare string",
    frame: { verb: "spawn", args: { extraArgs: "a|b" } },
  },
  {
    name: "a metacharacter nested in a shell-risk array",
    frame: { verb: "spawn", args: { extraArgs: [["safe"], ["a;b"]] } },
  },
  {
    name: "a shell-risk key nested deeper in the frame",
    frame: { verb: "spawn", args: { outer: { tmuxPath: "a|b" } } },
  },
  {
    name: "a spawn's real extraArgs beside a label of the same name, which is still scanned",
    frame: { verb: "spawn", args: { labels: { extraArgs: "fine" }, extraArgs: ["a;b"] } },
  },
  {
    name: "a labels key on a verb other than spawn, which is no label map",
    frame: { verb: "write", args: { labels: { extraArgs: "a;b" } } },
  },
  {
    name: "a labels key outside a spawn's args, which is no label map",
    frame: { verb: "spawn", labels: { extraArgs: "a;b" } },
  },
  {
    name: "a command-like label name, kept as opaque data",
    frame: { verb: "spawn", args: { seat: "grader-7", labels: { cmd: "run" } } },
  },
  {
    name: "a forbidden key nested inside a label's value",
    frame: { verb: "spawn", args: { labels: { run: { exec: "x" } } } },
  },

  { name: "a verb frame with no args", frame: { verb: "list" } },
  { name: "a verb frame with args", frame: { verb: "write", args: { seat: "builder-a", bytes: "ls\r" } } },
  { name: "null args, which read as absent", frame: { verb: "write", args: null } },
  { name: "an empty args object", frame: { verb: "write", args: {} } },
  { name: "benign extraArgs", frame: { verb: "spawn", args: { extraArgs: ["--model", "opus"] } } },
  { name: "a benign tmuxPath", frame: { verb: "spawn", args: { tmuxPath: "/usr/bin/tmux" } } },
  {
    name: "a spawn label named like a launch argument whose value holds a metacharacter, since labels are opaque",
    frame: {
      verb: "spawn",
      args: { seat: "grader-7", provider: "claude", labels: { extraArgs: "a;b", tmuxPath: "x|y && z" } },
    },
  },
  {
    name: "a shell-risk key nested inside a label's value, left to the spawn's parser to refuse",
    frame: { verb: "spawn", args: { labels: { run: { extraArgs: "a;b" } } } },
  },
  {
    name: "a metacharacter under a key that is not shell risk, which is not scanned",
    frame: { verb: "write", args: { seat: "builder-a", bytes: "ls | wc -l\r" } },
  },
  {
    name: "nesting at exactly the depth cap",
    frame: { verb: "write", deep: nestedArrays(AT_THE_DEPTH_CAP) },
  },
  {
    name: "a wide frame inside the node budget",
    frame: { verb: "write", wide: wideArray(INSIDE_THE_NODE_BUDGET) },
  },
  { name: "a benign frame twelve levels deep", frame: { verb: "write", deep: nestedArrays(BENIGN_DEPTH) } },
  { name: "a success reply", frame: { ok: true, result: {} } },
  {
    name: "a success reply with keys this build does not know, which is what keeps the hello additive",
    frame: { ok: true, result: { authenticated: true, somethingNewer: [1, 2] } },
  },
  { name: "a success reply with no result at all", frame: { ok: true } },
  { name: "a refusal carrying MALFORMED", frame: { ok: false, error: "MALFORMED", reason: "missing seat" } },
  {
    name: "a refusal carrying PRINCIPAL_DENIED",
    frame: { ok: false, error: "PRINCIPAL_DENIED", reason: "denied" },
  },
  {
    name: "a refusal carrying UNKNOWN_SEAT",
    frame: { ok: false, error: "UNKNOWN_SEAT", reason: "unknown seat builder-a" },
  },
  { name: "a refusal carrying SPAWN_FAILED", frame: { ok: false, error: "SPAWN_FAILED", reason: "boom" } },
  {
    name: "a refusal carrying BACKEND_DENIED",
    frame: { ok: false, error: "BACKEND_DENIED", reason: "quiesced" },
  },
];

describe("the frame guard refuses", () => {
  test.each(refused)("$name", (row) => {
    expect(guardFrame(row.frame)).toEqual({ ok: false, error: row.violation });
  });
});

describe("the frame guard accepts", () => {
  test.each(accepted)("$name", (row) => {
    expect(guardFrame(row.frame).ok).toBe(true);
  });
});
