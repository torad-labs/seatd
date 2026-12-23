import { expect, test } from "bun:test";
import { accepts, refusal } from "./_verb-argument-rows.ts";
import { VERB_TABLE } from "./verbs.ts";
import { parseDeclare as declare, parseResume as resume, parseStart as start } from "./verbs-lifecycle.ts";

const seat = "builder-a";
const launch = { seat, provider: "local", workDir: "work" } as const;
const options = { model: "opus", effort: "low", extraArgs: ["--verbose"] };

test("declare needs a provider and directory; start can inherit both from storage", () => {
  expect<unknown>(declare({ seat })).toEqual(refusal("missing provider"));
  expect<unknown>(declare({ seat, provider: "local" })).toEqual(refusal("missing workDir"));
  expect<unknown>(start({ seat })).toEqual(accepts({ seat }));
});

test("a launch preserves a relative directory and options without judging provider policy", () => {
  const declaration = {
    ...launch,
    ...options,
    ifAbsent: true,
    harnessSessionId: "s",
    endpoint: "http://10.0.0.5:80",
  };
  const override = { ...launch, ...options, resumeSessionId: "sess é 1" };
  expect<unknown>(declare(declaration)).toEqual(accepts(declaration));
  expect<unknown>(start(override)).toEqual(accepts(override));
});

test("null options mean inherit, while an explicit empty list clears stored arguments", () => {
  const inherited = { model: null, effort: null, extraArgs: null };
  expect<unknown>(
    declare({ ...launch, ...inherited, ifAbsent: null, harnessSessionId: null, endpoint: null }),
  ).toEqual(accepts(launch));
  expect<unknown>(
    start({ seat, provider: null, workDir: null, ...inherited, resumeSessionId: null }),
  ).toEqual(accepts({ seat }));
  expect<unknown>(declare({ ...launch, extraArgs: [], ifAbsent: false })).toEqual(
    accepts({ ...launch, extraArgs: [], ifAbsent: false }),
  );
  expect<unknown>(start({ seat, extraArgs: [] })).toEqual(accepts({ seat, extraArgs: [] }));
});

test("a mistyped override cannot silently fall back to storage or enable create-only", () => {
  for (const key of ["model", "effort", "endpoint", "harnessSessionId"]) {
    expect<unknown>(declare({ ...launch, [key]: true }), key).toEqual(refusal(`${key} must be a string`));
  }
  for (const key of ["provider", "workDir", "model", "effort", "resumeSessionId"]) {
    expect<unknown>(start({ seat, [key]: true }), key).toEqual(refusal(`${key} must be a string`));
  }
  expect<unknown>(resume({ seat, sessionId: true })).toEqual(refusal("sessionId must be a string"));
  expect<unknown>(declare({ ...launch, ifAbsent: "true" })).toEqual(refusal("ifAbsent must be a boolean"));
});

test("only legacy spawn defaults a scalar extraArgs, but no launch accepts a mixed list", () => {
  const scalar = { ...launch, extraArgs: "--a" };
  const wrongShape = refusal("extraArgs must be an array of strings");
  expect<unknown>(declare(scalar)).toEqual(wrongShape);
  expect<unknown>(start(scalar)).toEqual(wrongShape);
  expect(VERB_TABLE.spawn.parseArguments(scalar)).toMatchObject({ ok: true, value: { extraArgs: [] } });
  const mixed = { ...launch, extraArgs: ["--a", false] };
  const wrongEntry = refusal("extraArgs must contain only strings");
  expect<unknown>(declare(mixed)).toEqual(wrongEntry);
  expect<unknown>(start(mixed)).toEqual(wrongEntry);
  expect<unknown>(VERB_TABLE.spawn.parseArguments(mixed)).toEqual(wrongEntry);
});

test("session overrides distinguish null, blank, and a named session", () => {
  expect<unknown>(resume({ seat, sessionId: null })).toEqual(accepts({ seat, sessionId: undefined }));
  expect<unknown>(start({ seat, resumeSessionId: "" })).toEqual(accepts({ seat, resumeSessionId: "" }));
  expect<unknown>(resume({ seat, sessionId: "sess-1" })).toEqual(accepts({ seat, sessionId: "sess-1" }));
});

test("all session overrides reject the entire C0 range and DEL, including embedded controls", () => {
  const c0 = Array.from({ length: 32 }, (_, code) => code);
  const del = 127;
  const invalid = refusal("session id contains control characters");
  for (const code of [...c0, del]) {
    const sessionId = `sess${String.fromCharCode(code)}1`;
    expect<unknown>(declare({ ...launch, harnessSessionId: sessionId }), String(code)).toEqual(invalid);
    expect<unknown>(start({ seat, resumeSessionId: sessionId }), String(code)).toEqual(invalid);
    expect<unknown>(resume({ seat, sessionId }), String(code)).toEqual(invalid);
  }
});
