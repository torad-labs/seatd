import { describe, expect, test } from "bun:test";
import type { StartResult } from "@seatd/protocol/verb-results-lifecycle";
import type { Look } from "../style/look.policy.ts";
import { plainText } from "../style/paint.policy.ts";
import type { Block } from "../style/rich-line.types.ts";
import { startedBlock, stoppedBlock } from "./lifecycle-view.policy.ts";
import { recoveredBlock } from "./recover-view.policy.ts";

const PLAIN: Look = { isColor: false, isAscii: false, width: undefined, isLive: false };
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

describe("a seat spawned from its declaration", () => {
  test("says what was done to which seat, then its pid and wake as aligned fields, and never its token", () => {
    const lines = textOf(
      startedBlock({
        verb: "restarted",
        result: { ...started, isWakeSent: false, warnings: ["session id ignored"] },
        look: PLAIN,
      }),
    );
    expect(lines).toEqual([
      "✓ restarted b",
      "  pid      9",
      "  wake     not sent",
      "  warning  session id ignored",
    ]);
    expect(lines.join("\n")).not.toContain(SEAT_TOKEN);
  });

  test("an extension's fields sit under their wire keys, a value that is not text as the JSON the daemon sent", () => {
    const extensionFields: StartResult["extensionFields"] = [
      ["lane", { id: 2 }],
      ["count", PROBE_COUNT],
    ];
    expect(
      textOf(startedBlock({ verb: "started", result: { ...started, extensionFields }, look: PLAIN })),
    ).toEqual(["✓ started b", "  pid    9", '  lane   {"id":2}', "  count  3", "  wake   sent"]);
  });

  test("a stop of a seat with nothing running says so, still as done", () => {
    expect(textOf(stoppedBlock({ seat: "b", result: { isKilled: true }, look: PLAIN }))).toEqual([
      "✓ stopped b",
    ]);
    expect(textOf(stoppedBlock({ seat: "b", result: { isKilled: false }, look: PLAIN }))).toEqual([
      "✓ b is not running",
    ]);
  });
});

describe("recover", () => {
  test("is a table of every seat it acted on, the failed ones crossed in it, under a crossed verdict", () => {
    const lines = textOf(
      recoveredBlock(
        {
          recovered: [{ seat: "shell-a", pid: 2, isWakeSent: false }],
          failed: [{ seat: "b", reason: "unknown provider" }],
        },
        PLAIN,
      ),
    ).map((line) => line.trimEnd());
    expect(lines).toEqual([
      "✗ recovered 1 of 2 declared seats, 1 failed",
      "     seat     outcome    detail",
      "  ✓  shell-a  recovered  pid 2 · wake not sent",
      "  ✗  b        failed     unknown provider",
    ]);
  });

  test("with nothing to act on says so", () => {
    expect(textOf(recoveredBlock({ recovered: [], failed: [] }, PLAIN))).toEqual(["✓ nothing to recover"]);
  });
});
