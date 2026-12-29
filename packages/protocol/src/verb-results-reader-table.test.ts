import { describe, expect, test } from "bun:test";
import { accepts, refusal } from "./_verb-result-rows.ts";
import { VERB_TABLE } from "./verbs.ts";

describe("the reader table", () => {
  test("kill and stop agree on explicit results but only legacy kill allows a missing flag", () => {
    const { kill, stop } = VERB_TABLE;
    for (const killed of [false, true]) {
      const frame = { killed, future: true };
      const result = accepts({ isKilled: killed });
      expect<unknown>(stop.readResult(frame)).toEqual(result);
      expect<unknown>(kill.readResult(frame)).toEqual(result);
    }
    expect<unknown>(stop.readResult({ killed: false, processGone: true })).toEqual(
      accepts({ isKilled: false, isProcessGone: true }),
    );
    expect<unknown>(kill.readResult({ killed: false, processGone: true })).toEqual(
      accepts({ isKilled: false, isProcessGone: true }),
    );
    expect<unknown>(stop.readResult({})).toEqual(refusal("reply has no killed"));
    expect<unknown>(kill.readResult({})).toEqual(accepts({ isKilled: false }));
  });

  test("write discards fields unknown to this client", () => {
    expect<unknown>(VERB_TABLE.write.readResult({ future: true })).toEqual(accepts({}));
  });

  test("identify requires a token string without deciding which strings name live seats", () => {
    const parse = VERB_TABLE.identify.parseArguments;
    expect<unknown>(parse({ token: "" })).toEqual(accepts({ token: "" }));
    expect<unknown>(parse({ token: 7 })).toEqual(refusal("identify requires a token string"));
    expect<unknown>(parse(undefined)).toEqual(refusal("identify requires a token string"));
  });

  test("identify requires a seat and ignores unknown identity fields", () => {
    expect<unknown>(VERB_TABLE.identify.readResult({ seat: "grader-7", future: true })).toEqual(
      accepts({ seat: "grader-7" }),
    );
    expect<unknown>(VERB_TABLE.identify.readResult({})).toEqual(refusal("reply has no seat"));
  });
});
