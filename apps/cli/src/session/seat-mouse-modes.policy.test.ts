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
  test("a seat that set none leaves every mouse mode off", () => {
    expect(modesAfter("plain text", `${CSI}1;1H`).restore()).toBe(MOUSE_MODES_OFF);
  });

  test("tracking and encoding come back as the seat set them, together or apart", () => {
    expect(modesAfter(`${CSI}?1002;1006h`).restore()).toBe(`${MOUSE_MODES_OFF}${CSI}?1002h${CSI}?1006h`);
    expect(modesAfter(`${CSI}?1003h`, `x${CSI}?1015h`).restore()).toBe(
      `${MOUSE_MODES_OFF}${CSI}?1003h${CSI}?1015h`,
    );
  });

  test("a switch split across chunks is read whole", () => {
    expect(modesAfter("a\u001b", "[", "?10", "00;10", "05h b").restore()).toBe(
      `${MOUSE_MODES_OFF}${CSI}?1000h${CSI}?1005h`,
    );
  });

  test("a later tracking mode replaces the one before, and resetting any turns tracking off", () => {
    expect(modesAfter(`${CSI}?1000h${CSI}?1002h`).restore()).toBe(`${MOUSE_MODES_OFF}${CSI}?1002h`);
    expect(modesAfter(`${CSI}?1003h${CSI}?1000l`).restore()).toBe(MOUSE_MODES_OFF);
  });

  test("resetting an encoding that is not in force leaves the one that is", () => {
    expect(modesAfter(`${CSI}?9h${CSI}?1006h${CSI}?1005l`).restore()).toBe(
      `${MOUSE_MODES_OFF}${CSI}?9h${CSI}?1006h`,
    );
    expect(modesAfter(`${CSI}?1000h${CSI}?1006h${CSI}?1006l`).restore()).toBe(
      `${MOUSE_MODES_OFF}${CSI}?1000h`,
    );
  });

  test("what is not a private mode switch changes nothing", () => {
    const modes = modesAfter(`${CSI}1000h${CSI}?1000$p\u001b]0;${CSI}title\u0007${CSI}?1002m`);
    expect(modes.restore()).toBe(MOUSE_MODES_OFF);
  });

  test("a full reset turns every mouse mode off", () => {
    expect(modesAfter(`${CSI}?1002;1006h`, "\u001bc").restore()).toBe(MOUSE_MODES_OFF);
  });
});

describe("the terminal's alternate scroll", () => {
  test("is turned off once at the start, since the terminal's default may be on", () => {
    const modes = new SeatMouseModes();
    expect(modes.takeCorrection()).toBe(ALTERNATE_SCROLL_OFF);
    modes.accept(`${CSI}?1049h`);
    expect(modes.takeCorrection()).toBe("");
  });

  test("is left as the seat set it, on or off", () => {
    const modes = new SeatMouseModes();
    modes.accept(`${CSI}?1049h${CSI}?1007h`);
    expect(modes.takeCorrection()).toBe("");
  });

  test("is turned off again after a full reset puts the terminal back at its default", () => {
    const modes = new SeatMouseModes();
    modes.takeCorrection();
    modes.accept(`${CSI}?1007hthen\u001b`);
    modes.accept("cfresh");
    expect(modes.takeCorrection()).toBe(ALTERNATE_SCROLL_OFF);
    expect(modes.takeCorrection()).toBe("");
  });
});
