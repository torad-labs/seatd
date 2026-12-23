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

test("after an interrupted update the shell prints plain text in both character sets, wraps and overwrites", () => {
  using screen = new RioScreen(GRID);
  const drawing = `${ESC}(0qqq${ESC})0\u000eqqq`;
  screen.feed(encoder.encode(`${drawing}${CSI}?7l${CSI}4h${CSI}?2026hhidden`));
  // Use the shifted set and then G0, fill the row, wrap and overwrite y without moving z.
  const fill = "x".repeat(GRID.cols - "qxqx".length);
  const shellText = `qx\u000fqx${fill}yz${CSI}1GX`;
  screen.feed(encoder.encode(`${TERMINAL_RESTORE}${CSI}2J${CSI}H${shellText}`));
  expect(screen.frame().split("\n").slice(0, 2)).toEqual([`qxqx${fill}`, "Xz"]);
});
