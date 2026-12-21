import { describe, expect, test } from "bun:test";
import { wireOf } from "./_pipe-question-scene.ts";
import { endsTurn, type ResultDisposition, readResult } from "./pipe-result.policy.ts";

/*
 * Which result lines end a turn: the first sighting of an identity and a result with no identity do; a replay, a copy
 * of an identity already seen and a line Desktop cannot read do not. The launcher decides this once for every launch,
 * so a question asked after a result survives a replay of that result whether or not the daemon meters the seat.
 */

const FIRST = "271fd683-d1cd-4f1a-aecf-c8526ab09319";
const SECOND = "d746f299-91f0-4079-b0c4-71d41769acf1";

function resultLine(fields: Readonly<Record<string, unknown>>): string {
  return JSON.stringify({ type: "result", subtype: "success", ...fields });
}

interface Row {
  readonly name: string;
  readonly seen: readonly string[];
  readonly line: string;
  readonly disposition: ResultDisposition;
  readonly isTurnEnd: boolean;
  /** The identity the watch remembers once this result has ended its turn. */
  readonly key?: string;
}

const ROWS: readonly Row[] = [
  {
    name: "an identity not seen before is fresh and ends its turn",
    seen: [FIRST],
    line: resultLine({ uuid: SECOND }),
    disposition: "fresh",
    isTurnEnd: true,
    key: SECOND,
  },
  {
    name: "an identity seen before is a duplicate and ends nothing",
    seen: [FIRST],
    line: resultLine({ uuid: FIRST }),
    disposition: "duplicate",
    isTurnEnd: false,
  },
  {
    name: "an identity that differs only by case is the same identity",
    seen: [FIRST],
    line: resultLine({ uuid: FIRST.toUpperCase() }),
    disposition: "duplicate",
    isTurnEnd: false,
  },
  {
    name: "a fresh identity is remembered in one spelling",
    seen: [],
    line: resultLine({ uuid: SECOND.toUpperCase() }),
    disposition: "fresh",
    isTurnEnd: true,
    key: SECOND,
  },
  {
    name: "a result marked a replay ends nothing, even with an identity not seen before",
    seen: [],
    line: resultLine({ uuid: SECOND, isReplay: true }),
    disposition: "replay",
    isTurnEnd: false,
  },
  {
    name: "a result with no identity ends a turn, as an older program's does",
    seen: [FIRST],
    line: resultLine({}),
    disposition: "unidentified",
    isTurnEnd: true,
  },
  {
    name: "an identity that is no UUID identifies nothing, so the result ends a turn",
    seen: ["turn-1"],
    line: resultLine({ uuid: "turn-1" }),
    disposition: "unidentified",
    isTurnEnd: true,
  },
  {
    name: "a result that says it belongs to no user is still one turn ending",
    seen: [],
    line: resultLine({ uuid: SECOND, ...wireOf([["user_message_uuid", null]]) }),
    disposition: "fresh",
    isTurnEnd: true,
    key: SECOND,
  },
  {
    name: "a line that starts as a result and is no JSON object ends nothing",
    seen: [],
    line: '{"type":"result","uuid":"d746f299',
    disposition: "unreadable",
    isTurnEnd: false,
  },
];

describe("what a result line is to the turn it would end", () => {
  test.each(ROWS)("$name", (row) => {
    const read = readResult(new Set(row.seen), row.line);
    expect(read.disposition).toBe(row.disposition);
    expect(endsTurn(read.disposition)).toBe(row.isTurnEnd);
    expect(read.key).toBe(row.key);
  });

  test("a result's frame is handed on once read, for whoever reads its usage", () => {
    const usage = wireOf([["input_tokens", 2]]);
    const read = readResult(new Set(), resultLine({ uuid: SECOND, usage }));
    expect(read.frame).toMatchObject({ uuid: SECOND, usage });
    expect(readResult(new Set(), '{"type":"result",').frame).toBeUndefined();
  });
});
