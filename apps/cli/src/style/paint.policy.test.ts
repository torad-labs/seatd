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
  test("draws each tone in its color where color is on, and no escape where it is off", () => {
    const line = [
      "state ",
      toned("good", "running"),
      " ",
      toned("bad", "dead"),
      " ",
      toned("warn", "waiting"),
    ];
    expect(paint(line, COLOR)).toBe(
      `state ${ESC}[32mrunning${ESC}[0m ${ESC}[31mdead${ESC}[0m ${ESC}[33mwaiting${ESC}[0m`,
    );
    expect(paint(line, PLAIN)).toBe("state running dead waiting");
  });

  test("escapes what a seat wrote inside a colored piece, so only the paint's own color reaches the terminal", () => {
    const painted = paint([toned("name", `x${ESC}]52;c;${PAYLOAD}${BEL}y`)], COLOR);
    expect(painted).toBe(`${ESC}[1mx\\u001b]52;c;${PAYLOAD}\\u0007y${ESC}[0m`);
  });

  test("cuts a line wider than the look with the ellipsis, keeping the tone of the piece it cuts", () => {
    const line = ["label  ", toned("accent", "a-very-long-value-that-does-not-fit")];
    expect(paint(line, { ...COLOR, width: CUT_WIDTH })).toBe(`label  ${ESC}[36ma-very-l…${ESC}[0m`);
    expect(paint(line, { ...PLAIN, isAscii: true, width: CUT_WIDTH })).toBe("label  a-very...");
  });
});
