import { expect, test } from "bun:test";
import { parseJsonRecordLine, wireObject } from "../acp/acp-json.policy.ts";
import { asEscapedChild } from "./_pipe-question-scene.ts";
import { endsTurn, type ResultDisposition, readResultFrame } from "./pipe-result.policy.ts";

/*
 * Which result lines end a turn: the first sighting of an identity and a result with no identity do; a replay, a copy
 * of an identity already seen, a subagent's result however its line is spelled and a line Desktop cannot read do
 * not. The launcher decides this once for every launch, so a question asked after a result survives a replay of that
 * result whether or not the daemon meters the seat.
 */

const FIRST = "271fd683-d1cd-4f1a-aecf-c8526ab09319";
const SECOND = "d746f299-91f0-4079-b0c4-71d41769acf1";

function resultLine(fields: Readonly<Record<string, unknown>>): string {
  return JSON.stringify({ type: "result", subtype: "success", ...fields });
}

test("only a fresh top-level result reserves its normalized UUID; legacy results end a turn without one", () => {
  const seen = new Set([FIRST, "turn-1"]);
  const cases: readonly [ResultDisposition, boolean, string | undefined, readonly string[]][] = [
    [
      "fresh",
      true,
      SECOND,
      [
        resultLine({ uuid: SECOND }),
        resultLine({ uuid: SECOND.toUpperCase() }),
        resultLine({ uuid: SECOND, ...wireObject([["user_message_uuid", null]]) }),
        resultLine({ uuid: SECOND, ...wireObject([["parent_tool_use_id", null]]) }),
      ],
    ],
    ["duplicate", false, undefined, [FIRST, FIRST.toUpperCase()].map((uuid) => resultLine({ uuid }))],
    ["unidentified", true, undefined, [resultLine({}), resultLine({ uuid: "turn-1" })]],
    [
      "nested",
      false,
      undefined,
      [
        resultLine({ uuid: SECOND, ...wireObject([["parent_tool_use_id", "child"]]) }),
        asEscapedChild(resultLine({ uuid: SECOND })),
        resultLine({ uuid: SECOND, ...wireObject([["parent_tool_use_id", ""]]) }),
        resultLine({ uuid: SECOND, ...wireObject([["parent_tool_use_id", 0]]) }),
        resultLine({ uuid: SECOND, isSidechain: true }),
        `{"type":"result","uuid":"${SECOND}","type":"assistant"}`,
        resultLine({ uuid: SECOND, isReplay: true, isSidechain: true }),
      ],
    ],
    ["replay", false, undefined, [resultLine({ uuid: SECOND, isReplay: true })]],
    ["unreadable", false, undefined, ['{"type":"result","uuid":"d746f299']],
  ];
  for (const [expected, isEnd, key, lines] of cases) {
    for (const line of lines) {
      const read = readResultFrame(seen, parseJsonRecordLine(line));
      expect([read.disposition, endsTurn(read.disposition), read.key], line).toEqual([expected, isEnd, key]);
      expect(read.frame === undefined, line).toBe(expected === "unreadable");
    }
  }
  // The frame is handed on whole, for whoever reads its usage.
  const usage = wireObject([["input_tokens", 2]]);
  const read = readResultFrame(seen, parseJsonRecordLine(resultLine({ uuid: SECOND, usage })));
  expect(read.frame).toMatchObject({ uuid: SECOND, usage });
});
