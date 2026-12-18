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

for (const unit of UNITS) {
  test(`copy-mode boundaries match native terminal interpretation of ${JSON.stringify(unit)}`, () => {
    const boundary = new TerminalBoundary();
    for (let offset = 0; offset <= unit.length; offset += 1) {
      if (offset > 0) {
        boundary.accept(unit.charAt(offset - 1));
      }
      const prefix = unit.slice(0, offset);
      using screen = new RioScreen(GRID);
      screen.feed(encoder.encode(prefix));
      screen.feed(encoder.encode(SENTINEL));
      expect(boundary.isComplete, JSON.stringify(prefix)).toBe(screen.frame().includes(SENTINEL));
    }
  });
}

/** Seat bytes that save the cursor in the terminal's one slot, each fed a unit at a time, as chunks may split them. */
const CURSOR_SAVES = [`${ESC}7`, `${ESC}[s`, "\u009bs", `${ESC}[?1048h`, `${ESC}[?1049h`, `${ESC}[?25;1049h`];
/** Seat bytes that look alike and save nothing: margins, a reset of the mode, other modes, a restore, a string. */
const NO_CURSOR_SAVES = [`${ESC}[5;10s`, `${ESC}[?1049l`, `${ESC}[?25h`, `${ESC}8`, `${ESC}]0;7s\u0007`];

for (const unit of CURSOR_SAVES) {
  test(`${JSON.stringify(unit)} is a cursor save the seat's bytes made, and a local notice's reset keeps it`, () => {
    const boundary = new TerminalBoundary();
    for (const character of unit) {
      boundary.accept(character);
    }
    boundary.reset();
    expect(boundary.hasSavedCursor).toBe(true);
  });
}

for (const unit of NO_CURSOR_SAVES) {
  test(`${JSON.stringify(unit)} saves no cursor`, () => {
    const boundary = new TerminalBoundary();
    boundary.accept(unit);
    expect(boundary.hasSavedCursor).toBe(false);
  });
}
