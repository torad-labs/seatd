import { expect, test } from "bun:test";
import type { TtyPort } from "../adapters/tty/tty.adapter.ts";
import { createFakeTerminal } from "../session/_fake-terminal.ts";
import { createTopScreen } from "./top-screen.service.ts";

/*
 * Closing the view puts the person's terminal back. A terminal that is already gone cannot be put back and needs no
 * word about it; any other failure to put it back is the person's to hear, since their terminal may be left raw.
 */

/** The lines `top` prints on standard error when its terminal refuses to leave raw mode and to restore its screen. */
function closedOver(failure: Error): string[] {
  const lines: string[] = [];
  const terminal = createFakeTerminal();
  const tty: TtyPort = {
    ...terminal,
    exitRawMode(): void {
      throw failure;
    },
    writeBeforeExit(): void {
      throw failure;
    },
  };
  const output = {
    out: (): void => undefined,
    err: (line: string): void => {
      lines.push(line);
    },
  };
  const screen = createTopScreen(tty, output);
  try {
    screen.open();
    screen.close();
  } finally {
    screen.release();
  }
  return lines;
}

test("closing over a terminal that is gone says nothing, whether the failure carries a code or only the code's name", () => {
  expect(closedOver(Object.assign(new Error("closed"), { code: "EIO" }))).toEqual([]);
  expect(closedOver(new Error("EPIPE: broken pipe, write"))).toEqual([]);
  expect(closedOver(Object.assign(new Error("Socket is closed"), { code: "ERR_SOCKET_CLOSED" }))).toEqual([]);
});

test("closing over a terminal that fails for any other reason says what failed, for raw mode and for the screen", () => {
  expect(closedOver(new Error("the terminal refused"))).toEqual([
    "top: failed to exit raw mode: the terminal refused",
    "top: failed to restore terminal screen: the terminal refused",
  ]);
});
