import { expect, test } from "bun:test";
import { accepts, refusal } from "./_verb-result-rows.ts";
import { readWhoamiResult, WHOAMI_VERB } from "./verb-whoami.ts";

test("whoami opts into a kind with a literal boolean only", () => {
  const parse = WHOAMI_VERB.parseArguments;
  expect<unknown>(parse({})).toEqual(accepts({ isKindAsked: false }));
  for (const kind of [true, false]) {
    expect<unknown>(parse({ kind })).toEqual(accepts({ isKindAsked: kind }));
  }
  expect<unknown>(parse({ kind: null })).toEqual(refusal("whoami kind must be a boolean"));
});

test("identity always requires a seat and distinguishes absent, future and malformed kinds", () => {
  const seat = "builder-a";
  expect<unknown>(readWhoamiResult({})).toEqual(refusal("reply has no seat"));
  expect<unknown>(readWhoamiResult({ seat, future: true })).toStrictEqual(accepts({ seat }));
  for (const kind of ["seat", "role", "host"]) {
    expect<unknown>(readWhoamiResult({ seat, kind })).toEqual(accepts({ seat, kind }));
  }
  expect<unknown>(readWhoamiResult({ seat, kind: "service" })).toEqual(accepts({ seat, kind: "unknown" }));
  expect<unknown>(readWhoamiResult({ seat, kind: 1 })).toEqual(refusal("reply has no valid kind"));
});
