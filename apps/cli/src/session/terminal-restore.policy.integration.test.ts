import { expect, test } from "bun:test";
import { RioScreen } from "@seatd/screen-engine";
import { TERMINAL_RESTORE } from "./terminal-restore.policy.ts";

/**
 * What a detach hands back, as a real terminal draws it: the restore is fed after seat output that left its
 * line state changed, and the shell's next text must draw as the shell meant it.
 */

const ESC = "\u001b";
const CSI = `${ESC}[`;
const GRID = { cols: 10, rows: 4 };
const encoder = new TextEncoder();

/** The frame a terminal shows after `seatBytes`, then the restore, then `shellText` at the top-left corner. */
function shellFrameAfter(seatBytes: string, shellText: string): string {
  using screen = new RioScreen(GRID);
  screen.feed(encoder.encode(seatBytes));
  screen.feed(encoder.encode(`${TERMINAL_RESTORE}${CSI}2J${CSI}H${shellText}`));
  return screen.frame();
}

test("a seat's DEC line drawing does not turn the shell's letters into lines", () => {
  const frame = shellFrameAfter(`${ESC}(0qqq`, "qx");
  expect(frame.split("\n")[0]).toBe("qx");
});

test("a seat's shift-out does not leave the shell drawing from G1", () => {
  const frame = shellFrameAfter(`${ESC})0\u000eqqq`, "qx");
  expect(frame.split("\n")[0]).toBe("qx");
});

test("a seat that turned autowrap off leaves the shell's long line wrapping onto the next row", () => {
  const line = "x".repeat(GRID.cols);
  const frame = shellFrameAfter(`${CSI}?7l`, `${line}yz`);
  expect(frame.split("\n").slice(0, 2)).toEqual([line, "yz"]);
});

test("a seat that turned insert mode on leaves the shell overwriting what is under the cursor", () => {
  const frame = shellFrameAfter(`${CSI}4h`, `abc${CSI}1GX`);
  expect(frame.split("\n")[0]).toBe("Xbc");
});

test("a synchronized update the detach cut short is ended, so what follows is drawn", () => {
  const frame = shellFrameAfter(`${CSI}?2026hhidden`, "shown");
  expect(frame.split("\n")[0]).toBe("shown");
});
