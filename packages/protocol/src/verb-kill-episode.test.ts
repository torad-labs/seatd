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
  test("exit evidence requires a positive Stop; older peers still see only the boolean", () => {
    const signaled = { signal: 9 };
    for (const result of [{}, { observedExit: signaled }]) {
      expect(read(result)).toEqual(refusal("reply has no killed"));
    }
    for (const killed of [true, false]) {
      const plain = accepts({ isKilled: killed, observedExit: undefined });
      expect(read({ killed })).toEqual(plain);
      expect(readStopResult({ killed, observedExit: signaled })).toEqual({
        ok: true,
        value: { isKilled: killed },
      });
    }
    expect(read({ killed: false, observedExit: signaled })).toEqual(
      accepts({ isKilled: false, observedExit: undefined }),
    );
    for (const observedExit of [signaled, { exitCode: 0 }, { exitCode: 143, signal: 15 }]) {
      expect(read({ killed: true, observedExit })).toEqual(
        accepts({
          isKilled: true,
          observedExit: { exitCode: undefined, signal: undefined, ...observedExit },
        }),
      );
    }
  });

  test("malformed optional exit evidence never invalidates a positive Stop", () => {
    const invalid = [
      ["an empty exit", {}],
      ["an exit that names neither code nor signal", { note: "x" }],
      ["a signal given by name", { signal: "SIGKILL" }],
      ["a fractional code", { exitCode: 1.5 }],
      ["a negative signal", { signal: -9 }],
      ["a signal of zero, which is no signal", { signal: 0 }],
      ["an exit that is not an object", "SIGKILL"],
      ["an exit that is null", null],
    ] as const;
    for (const [name, observedExit] of invalid) {
      expect<unknown>(read({ killed: true, observedExit }), name).toEqual(
        accepts({ isKilled: true, observedExit: undefined }),
      );
    }
  });
});
