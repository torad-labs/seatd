import { describe, expect, test } from "bun:test";
import { ALTERNATE_SCROLL_OFF, MOUSE_MODES_OFF, SeatMouseModes } from "./seat-mouse-modes.policy.ts";

const CSI = "\u001b[";

function modesAfter(...chunks: string[]): SeatMouseModes {
  const modes = new SeatMouseModes();
  for (const chunk of chunks) {
    modes.accept(chunk);
  }
  return modes;
}

describe("the mouse modes the seat's output leaves on", () => {
  test("tracking and encoding are independent of grouping or chunk boundaries", () => {
    for (const tracking of ["9", "1000", "1002", "1003"]) {
      for (const encoding of ["1005", "1006", "1015"]) {
        const grouped = `${CSI}?${tracking};${encoding}h`;
        const separate = `${CSI}?${tracking}h${CSI}?${encoding}h`;
        const expected = MOUSE_MODES_OFF + separate;
        expect(modesAfter(grouped).restore(), grouped).toBe(expected);
        expect(modesAfter(...`a${grouped} b`).restore(), grouped).toBe(expected);
        expect(modesAfter(separate).restore(), separate).toBe(expected);
      }
    }
  });

  test("only private mode switches affect tracking and only the matching reset drops the encoding", () => {
    const inert = `${CSI}1000h${CSI}?1000$p\u001b]0;${CSI}title\u0007${CSI}?1002m`;
    const modes = modesAfter(inert);
    expect(modes.restore()).toBe(MOUSE_MODES_OFF);
    modes.accept(`${CSI}?1000h${CSI}?1002h`);
    const tracking = `${MOUSE_MODES_OFF}${CSI}?1002h`;
    expect(modes.restore()).toBe(tracking);
    modes.accept(inert);
    expect(modes.restore()).toBe(tracking);
    modes.accept(`${CSI}?9h${CSI}?1006h${CSI}?1005l`);
    expect(modes.restore()).toBe(`${MOUSE_MODES_OFF}${CSI}?9h${CSI}?1006h`);
    modes.accept(`${CSI}?1000h${CSI}?1006l`);
    expect(modes.restore()).toBe(`${MOUSE_MODES_OFF}${CSI}?1000h`);
    modes.accept(`${CSI}?1003h${CSI}?1000l`);
    expect(modes.restore()).toBe(MOUSE_MODES_OFF);
  });
});

test("alternate scroll is corrected once at startup and after full reset, never over an explicit setting", () => {
  const modes = new SeatMouseModes();
  expect(modes.takeCorrection()).toBe(ALTERNATE_SCROLL_OFF);
  modes.accept(`${CSI}?1049h`);
  expect(modes.takeCorrection()).toBe("");
  modes.accept(`${CSI}?1002;1006h${CSI}?1007h`);
  expect(modes.takeCorrection()).toBe("");
  modes.accept("then\u001b");
  modes.accept("cfresh");
  expect(modes.restore()).toBe(MOUSE_MODES_OFF);
  expect(modes.takeCorrection()).toBe(ALTERNATE_SCROLL_OFF);
  expect(modes.takeCorrection()).toBe("");
});
