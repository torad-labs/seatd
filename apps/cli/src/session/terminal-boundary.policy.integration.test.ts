import { expect, test } from "bun:test";
import { RioScreen } from "@seatd/screen-engine";
import { TerminalBoundary } from "./terminal-boundary.policy.ts";

const SENTINEL = "copy-boundary-sentinel";
const GRID = { cols: 80, rows: 24 };
const encoder = new TextEncoder();
const ESC = "\u001b";
const UNITS = [
  `${ESC}[31m`,
  `${ESC}(B`,
  `${ESC}]0;title\u0007`,
  `${ESC}Ppayload${ESC}\\`,
  `${ESC}]0;title\u0018`,
  `${ESC}Ppayload\u001a`,
  `${ESC}]0;title${ESC}[31mvisible`,
  `${ESC}Ppayload${ESC}[31mvisible`,
  `${ESC}_payload${ESC}[31mvisible`,
  `${ESC}^payload${ESC}[31mvisible`,
  `${ESC}Xpayload${ESC}[31mvisible`,
  `${ESC}]0;title${ESC}]0;replacement\u0007`,
  `${ESC}Ppayload${ESC}]0;replacement\u0007`,
  `${ESC}]0;C:\\dir\\file\u0007`,
  `${ESC}Ppay\\load${ESC}\\`,
];

test("at every cut in a mixed stream copy notices print exactly when rio-vt can show them", () => {
  const boundary = new TerminalBoundary();
  const stream = UNITS.join("");
  for (let offset = 0; offset <= stream.length; offset += 1) {
    if (offset > 0) {
      boundary.accept(stream.charAt(offset - 1));
    }
    const prefix = stream.slice(0, offset);
    using screen = new RioScreen(GRID);
    screen.feed(encoder.encode(prefix));
    screen.feed(encoder.encode(SENTINEL));
    expect(boundary.isComplete, `cut ${offset}: ${JSON.stringify(prefix)}`).toBe(
      screen.frame().includes(SENTINEL),
    );
  }
});

/** Seat bytes that save the cursor in the terminal's one slot, each fed a unit at a time, as chunks may split them. */
const CURSOR_SAVES = [`${ESC}7`, `${ESC}[s`, "\u009bs", `${ESC}[?1048h`, `${ESC}[?1049h`, `${ESC}[?25;1049h`];
/** Seat bytes that look alike and save nothing: margins, a reset of the mode, other modes, a restore, a string. */
const NO_CURSOR_SAVES = [`${ESC}[5;10s`, `${ESC}[?1049l`, `${ESC}[?25h`, `${ESC}8`, `${ESC}]0;7s\u0007`];

test("only a completed cursor save claims the slot and neither local notices nor lookalikes release it", () => {
  const lookalikes = NO_CURSOR_SAVES.join("");
  for (const save of CURSOR_SAVES) {
    const boundary = new TerminalBoundary();
    const label = JSON.stringify(save);
    for (const unit of NO_CURSOR_SAVES) {
      boundary.accept(unit);
      expect(boundary.hasSavedCursor, JSON.stringify(unit)).toBe(false);
    }
    for (const unit of save) {
      expect(boundary.hasSavedCursor, label).toBe(false);
      boundary.accept(unit);
    }
    expect(boundary.hasSavedCursor, label).toBe(true);
    boundary.reset();
    boundary.accept(lookalikes);
    expect(boundary.hasSavedCursor, label).toBe(true);
  }
});
