import { expect, test } from "bun:test";
import { guardFrame } from "./frame-guard.ts";

type Frame = Parameters<typeof guardFrame>[0];
/** Nesting far past the depth cap of 64, which the guard must refuse without overflowing its stack. */
const DEPTH_BOMB_LEVELS = 10_000;
const AT_THE_DEPTH_CAP = 64;
const NODE_BUDGET = 100_000;
/** Root, verb and the array itself count before its individual items. */
const ENVELOPE_NODES = 3;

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

test("a frame needs an object and a verb or boolean reply marker", () => {
  expect(guardFrame(null)).toEqual({ ok: false, error: "notAnObject" });
  expect(guardFrame([{ verb: "write" }])).toEqual({ ok: false, error: "notAnObject" });
  const missing = { ok: false, error: "neitherVerbNorOk" } as const;
  expect(guardFrame({})).toEqual(missing);
  expect(guardFrame({ verb: null })).toEqual(missing);
  expect(guardFrame({ ok: "true" })).toEqual(missing);
});

test("only a registered, case-sensitive verb can carry arguments", () => {
  const unknown = { ok: false, error: "unknownVerb" } as const;
  expect(guardFrame({ verb: 7 })).toEqual(unknown);
  expect(guardFrame({ verb: "Write" })).toEqual(unknown);
  expect(guardFrame({ verb: "write", args: null })).toEqual({
    ok: true,
    value: { kind: "verb", verb: "write" },
  });
  expect(guardFrame({ verb: "write", args: [] })).toEqual({ ok: false, error: "argsNotAnObject" });
});

test("the depth limit is inclusive and applies even inside opaque labels", () => {
  expect(guardFrame({ verb: "write", deep: nestedArrays(AT_THE_DEPTH_CAP) }).ok).toBe(true);
  const exceeded = { ok: false, error: "depthExceeded" } as const;
  expect(guardFrame({ verb: "write", deep: nestedArrays(AT_THE_DEPTH_CAP + 1) })).toEqual(exceeded);
  expect(guardFrame({ verb: "spawn", args: { labels: { deep: nestedArrays(DEPTH_BOMB_LEVELS) } } })).toEqual(
    exceeded,
  );
});

test("one extra element in an extension array exceeds the exact frame-wide node budget", () => {
  const width = NODE_BUDGET - ENVELOPE_NODES;
  expect(guardFrame({ verb: "write", wide: wideArray(width) }).ok).toBe(true);
  expect(guardFrame({ verb: "write", wide: wideArray(width + 1) })).toEqual({
    ok: false,
    error: "nodeBudgetExceeded",
  });
});

test("a refusal requires a known error code and keeps its payload intact", () => {
  const payload = { ok: false, error: "UNKNOWN_SEAT", reason: "no such seat" };
  expect(guardFrame(payload)).toEqual({ ok: true, value: { kind: "response", payload } });
  const invalid = { ok: false, error: "unknownErrorCode" } as const;
  expect(guardFrame({ ok: false })).toEqual(invalid);
  expect(guardFrame({ ...payload, error: "TIMEOUT" })).toEqual(invalid);
  expect(guardFrame({ ...payload, error: 500 })).toEqual(invalid);
});

test("spawn passes literal arguments, opaque labels and extension fields through unchanged", () => {
  const args = {
    seat: "grader-7",
    provider: "tool",
    extraArgs: ["a|b", "a&&b", "a;b", "a`b", "a$(b)", "a\nb", "a\rb", "a>b", "a<b", "a&b"],
    labels: { cmd: "run", extraArgs: "a;b", tmuxPath: "x|y && z" },
    argv: ["sh"],
    "args-as-shell": true,
    cmd: "sh",
    exec: "sh",
    entries: [{ exec: "sh" }],
    tmuxPath: "/path with spaces/a;b",
  };
  const expected = structuredClone(args);
  expect(guardFrame({ verb: "spawn", args })).toEqual({
    ok: true,
    value: { kind: "verb", verb: "spawn", args: expected },
  });
});

test("opaque arguments are not interpreted even under nested launch and label keys", () => {
  const text = "literal | <> && ;";
  for (const verb of ["spawn", "write"]) {
    const args = { extraArgs: text, labels: { exec: text }, nested: [{ argv: [[text]] }], bytes: text };
    expect(guardFrame({ verb, args, labels: { cmd: text } })).toEqual({
      ok: true,
      value: { kind: "verb", verb, args },
    });
  }
});
