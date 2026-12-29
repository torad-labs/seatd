import { describe, expect, test } from "bun:test";
import type { StartResult } from "@seatd/protocol/verb-results-lifecycle";
import { startedWire, stoppedWire } from "../cli/wire-json.policy.ts";
import { PLAIN_LOOK } from "../style/_plain-look.ts";
import { plainText } from "../style/paint.policy.ts";
import type { Block } from "../style/rich-line.types.ts";
import { startedBlock, stoppedBlock } from "./lifecycle-view.policy.ts";

const SEAT_TOKEN = "this-seat-token-must-never-be-printed";
/** What the daemon reports a probe counted, as a bare number the line must print as it came. */
const PROBE_COUNT = 3;

function textOf(block: Block): string[] {
  return block.map(plainText);
}

const started: StartResult = {
  seat: "b",
  pid: 9,
  token: SEAT_TOKEN,
  extensionFields: [],
  isWakeSent: true,
  warnings: [],
};

test("stop reports an already stopped seat as a success, with killed false on the wire", () => {
  const stopped = { isKilled: true };
  const idle = { isKilled: false };
  const gone = { isKilled: false, isProcessGone: true };
  const command = { seat: "b", look: PLAIN_LOOK };
  expect(textOf(stoppedBlock({ ...command, result: stopped }))).toEqual(["✓ stopped b"]);
  expect(textOf(stoppedBlock({ ...command, result: idle }))).toEqual(["✓ b is not running"]);
  expect(textOf(stoppedBlock({ ...command, result: gone }))).toEqual([
    "✓ b is not running (its process ended while seatd was down)",
  ]);
  expect(stoppedWire(stopped)).toEqual({ killed: true });
  expect(stoppedWire(idle)).toEqual({ killed: false });
  expect(stoppedWire(gone)).toEqual({ killed: false, processGone: true });
});

describe("a seat spawned from its declaration", () => {
  test("the table aligns to the widest extension or warning and never prints the seat token", () => {
    const extensionFields: StartResult["extensionFields"] = [
      ["lane", { id: 2 }],
      ["count", PROBE_COUNT],
      ["__proto__", "p"],
    ];
    const result = { ...started, extensionFields, warnings: ["note"] };
    expect(textOf(startedBlock({ verb: "started", result, look: PLAIN_LOOK }))).toEqual([
      "✓ started b",
      "  pid        9",
      '  lane       {"id":2}',
      "  count      3",
      "  __proto__  p",
      "  wake       sent",
      "  warning    note",
    ]);
    const wire = startedWire(result);
    expect(Object.getPrototypeOf(wire)).toBe(Object.prototype);
    expect(JSON.stringify(wire)).toBe(
      '{"seat":"b","pid":9,"wakeSent":true,"warnings":["note"],"lane":{"id":2},"count":3,"__proto__":"p"}',
    );
    expect(JSON.stringify(wire)).not.toContain(SEAT_TOKEN);
    const restarted = textOf(
      startedBlock({
        verb: "restarted",
        result: { ...started, isWakeSent: false, warnings: ["session id ignored"] },
        look: PLAIN_LOOK,
      }),
    );
    expect(restarted).toEqual([
      "✓ restarted b",
      "  pid      9",
      "  wake     not sent",
      "  warning  session id ignored",
    ]);
    expect(restarted.join("\n")).not.toContain(SEAT_TOKEN);
  });
});
