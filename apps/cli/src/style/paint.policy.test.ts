import { describe, expect, test } from "bun:test";
import type { Look } from "./look.policy.ts";
import { paint, toned } from "./paint.policy.ts";

const COLOR: Look = { isColor: true, isAscii: false, width: undefined, isLive: false };
const PLAIN: Look = { isColor: false, isAscii: false, width: undefined, isLive: false };
const ESC = "\u001b";
const BEL = "\u0007";
/** What a hostile seat would print to write the terminal's clipboard. */
const PAYLOAD = btoa("evil");
const CUT_WIDTH = 16;

describe("paint", () => {
  test("keeps tones through clipping, escaping hostile text in both color and plain output", () => {
    const line = [
      "label  ",
      toned("accent", "a-very-long-value"),
      " ",
      toned("name", `x${ESC}]52;c;${PAYLOAD}${BEL}y`),
      " state ",
      toned("good", "running"),
      " ",
      toned("bad", "dead"),
      " ",
      toned("warn", "waiting"),
    ];
    const escaped = `x\\u001b]52;c;${PAYLOAD}\\u0007y`;
    expect(paint(line, COLOR)).toBe(
      `label  ${ESC}[36ma-very-long-value${ESC}[0m ${ESC}[1m${escaped}${ESC}[0m state ${ESC}[32mrunning${ESC}[0m ${ESC}[31mdead${ESC}[0m ${ESC}[33mwaiting${ESC}[0m`,
    );
    expect(paint(line, PLAIN)).toBe(`label  a-very-long-value ${escaped} state running dead waiting`);
    expect(paint(line, { ...COLOR, width: CUT_WIDTH })).toBe(`label  ${ESC}[36ma-very-l…${ESC}[0m`);
    expect(paint(line, { ...PLAIN, isAscii: true, width: CUT_WIDTH })).toBe("label  a-very...");
  });
});
