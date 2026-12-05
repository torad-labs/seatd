import { describe, expect, test } from "bun:test";
import { accepts, refusal } from "./_verb-result-rows.ts";
import type { JsonValue } from "./json-value.types.ts";
import { KILL_EPISODE_VERB } from "./verb-kill-episode.ts";
import { readStopResult } from "./verb-results-lifecycle.ts";

/*
 * A Stop by episode answers `killed` as a stop always did, and may carry the exit its process was seen to have by the
 * time of the answer. That exit is evidence of how the process ended, never a claim that the Stop ended it, so it
 * rides only with a positive answer and an answer without it, from a daemon that has none to give, reads as before.
 */

const read: (result: JsonValue) => unknown = KILL_EPISODE_VERB.readResult;

describe("a reply to a Stop by episode", () => {
  test("from a daemon with no exit to give reads as the boolean it always was", () => {
    expect<unknown>(read({ killed: true })).toEqual(accepts({ isKilled: true, observedExit: undefined }));
    expect<unknown>(read({ killed: false })).toEqual(accepts({ isKilled: false, observedExit: undefined }));
  });

  test("still needs its `killed`", () => {
    expect<unknown>(read({})).toEqual(refusal("reply has no killed"));
    expect<unknown>(read({ observedExit: { signal: 9 } })).toEqual(refusal("reply has no killed"));
  });

  test("carries the observed code or signal, as a roster row does", () => {
    expect<unknown>(read({ killed: true, observedExit: { signal: 9 } })).toEqual(
      accepts({ isKilled: true, observedExit: { exitCode: undefined, signal: 9 } }),
    );
    expect<unknown>(read({ killed: true, observedExit: { exitCode: 0 } })).toEqual(
      accepts({ isKilled: true, observedExit: { exitCode: 0, signal: undefined } }),
    );
    expect<unknown>(read({ killed: true, observedExit: { exitCode: 143, signal: 15 } })).toEqual(
      accepts({ isKilled: true, observedExit: { exitCode: 143, signal: 15 } }),
    );
  });

  test("never turns an exit into evidence when the Stop was not positive", () => {
    expect<unknown>(read({ killed: false, observedExit: { signal: 9 } })).toEqual(
      accepts({ isKilled: false, observedExit: undefined }),
    );
  });

  test.each([
    ["an empty exit", {}],
    ["an exit that names neither code nor signal", { note: "x" }],
    ["a signal given by name", { signal: "SIGKILL" }],
    ["a fractional code", { exitCode: 1.5 }],
    ["a negative signal", { signal: -9 }],
    ["a signal of zero, which is no signal", { signal: 0 }],
    ["an exit that is not an object", "SIGKILL"],
    ["an exit that is null", null],
  ])("invents no exit from %s, and the Stop still reads", (_name, observedExit) => {
    expect<unknown>(read({ killed: true, observedExit })).toEqual(
      accepts({ isKilled: true, observedExit: undefined }),
    );
  });

  test("a peer built before the exit existed reads the same reply as a plain Stop", () => {
    expect<unknown>(readStopResult({ killed: true, observedExit: { signal: 9 } })).toEqual(
      accepts({ isKilled: true }),
    );
  });
});
