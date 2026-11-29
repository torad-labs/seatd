import { describe, expect, test } from "bun:test";
import { createRioScreenEngineFactory } from "../../../feature-daemon/src/adapters/rio-screen/rio-screen.adapter.ts";
import { inSession } from "./_attach-fixture.ts";
import { createFakeTerminal, until } from "./_fake-terminal.ts";
import { bytesOfWrite } from "./_stand-in-daemon.ts";
import { ALTERNATE_SCROLL_OFF } from "./seat-mouse-modes.policy.ts";
import { TERMINAL_RESTORE } from "./terminal-restore.policy.ts";

/**
 * The mouse on the seat's own byte stream, as with the program running in the person's terminal: the
 * attach against the real client over a real unix socket, with the daemon and the terminal as stand-ins.
 */

const ESC = "\u001b";
const GRID = { cols: 80, rows: 24 };

describe("the mouse on the seat's own byte stream", () => {
  test(
    "no mouse mode is turned on by the client, alternate scroll is turned off before the seat's first byte, and every mouse mode is off on the way out",
    inSession(async (attach) => {
      const { daemon, tty, ending } = await attach({ isViewport: false });
      daemon.output("seat");
      daemon.exit();
      expect(await ending).toEqual({ cause: "seat-exited" });
      expect(tty.written).toEqual([ALTERNATE_SCROLL_OFF, "seat", TERMINAL_RESTORE]);
      expect(TERMINAL_RESTORE).toContain(`${ESC}[?1002l`);
      expect(TERMINAL_RESTORE).toContain(`${ESC}[?1006l`);
    }),
  );

  test(
    "the seat's own mouse modes reach the terminal, and a full reset of it turns alternate scroll off again",
    inSession(async (attach) => {
      const { daemon, tty, ending } = await attach({ isViewport: false });
      daemon.output(`${ESC}[?1002;1006h`);
      daemon.output(`${ESC}cfresh`);
      await until(
        () => tty.written.join("").endsWith(`fresh${ALTERNATE_SCROLL_OFF}`),
        "the reset's correction",
      );
      daemon.exit();
      expect(await ending).toEqual({ cause: "seat-exited" });
      const seat = `${ESC}[?1002;1006h${ESC}cfresh`;
      expect(tty.written.join("")).toBe(
        `${ALTERNATE_SCROLL_OFF}${seat}${ALTERNATE_SCROLL_OFF}${TERMINAL_RESTORE}`,
      );
    }),
  );

  test(
    "every mouse report the terminal sends reaches the seat as it was sent, wheel steps and clicks alike",
    inSession(async (attach) => {
      const { daemon, tty, ending } = await attach({ isViewport: false });
      const reports = `a${ESC}[<64;10;5M${ESC}[<65;10;5Mb${ESC}[<0;3;4M${ESC}[<0;3;4mc${ESC}[M #!${ESC}[32;300;9M`;
      tty.type(reports);
      await until(() => daemon.writes.length === 1, "the keys");
      expect(bytesOfWrite(daemon.writes[0] ?? { bytes: "", encoding: undefined })).toEqual(
        new TextEncoder().encode(reports),
      );
      tty.type("\u0001d");
      expect(await ending).toEqual({ cause: "detached" });
    }),
  );
});

test(
  "a raw mouse report split across reads goes to the seat at once, and the detach chord after it still detaches",
  inSession(async (attach) => {
    const { daemon, tty, ending } = await attach({ isViewport: false });
    tty.type(`${ESC}[<64;1`);
    await until(() => daemon.writes.length === 1, "the first half");
    tty.type("0;5M\u0001d");
    expect(await ending).toEqual({ cause: "detached" });
    await until(() => daemon.writes.length === 2, "the second half");
    expect(daemon.writes.map((write) => write.bytes)).toEqual([`${ESC}[<64;1`, "0;5M"]);
  }),
);

for (const { isSafeRender, under } of [
  { isSafeRender: false, under: "" },
  { isSafeRender: true, under: ", under --safe" },
]) {
  test(
    `a program that resets its terminal leaves the person's as a reset leaves it directly, with no mouse reporting${under}`,
    inSession(async (attach) => {
      const engines = createRioScreenEngineFactory({ libraryPath: undefined, scrollback: undefined });
      const encoder = new TextEncoder();
      using direct = engines.create(GRID);
      using person = engines.create(GRID);
      const tty = createFakeTerminal({
        onOutput: (bytes: string): void => {
          person.feed(encoder.encode(bytes));
        },
      });
      const { daemon, ending } = await attach({ tty, isViewport: false, isSafeRender });
      const modes = `${ESC}[?1049h${ESC}[?1h${ESC}[?1002;1006h${ESC}[?1007h${ESC}[?2004hfull screen`;
      const reset = `${ESC}cfresh`;
      for (const chunk of [modes, reset]) {
        direct.feed(encoder.encode(chunk));
        daemon.output(chunk);
      }
      await until(() => person.frame() === direct.frame(), "the reset to reach the terminal");
      expect(person.inputModes()).toBe(direct.inputModes());
      expect(person.inputModes()).not.toContain(`${ESC}[?1002h`);
      expect(person.inputModes()).not.toContain(`${ESC}[?1006h`);
      expect(person.modes()).toEqual(direct.modes());
      expect(person.cursor()).toEqual(direct.cursor());
      daemon.exit();
      expect(await ending).toEqual({ cause: "seat-exited" });
    }),
  );
}

test(
  "under --safe a blocked sequence leaves a full-screen program's cells where it drew them, and is said once the terminal is back",
  inSession(async (attach) => {
    const engines = createRioScreenEngineFactory({ libraryPath: undefined, scrollback: undefined });
    const encoder = new TextEncoder();
    using direct = engines.create(GRID);
    using person = engines.create(GRID);
    let transcript = "";
    const tty = createFakeTerminal({
      onOutput: (bytes: string): void => {
        transcript += bytes;
        person.feed(encoder.encode(bytes));
      },
    });
    const { daemon, ending, reports } = await attach({ tty, isViewport: false, isSafeRender: true });
    // Its cursor rests on its last row, as Claude Code's does, so a line drawn there would scroll its screen.
    const screen = `${ESC}[?1049h${ESC}[?1002;1006h${ESC}[2J${ESC}[9;37H@${ESC}[${GRID.rows};1H> `;
    for (const chunk of [screen, `${ESC}[?2031h`]) {
      direct.feed(encoder.encode(chunk));
      daemon.output(chunk);
    }
    await until(() => person.frame() === direct.frame(), "the program's screen");
    expect(person.frame()).toBe(direct.frame());
    expect(person.cursor()).toEqual(direct.cursor());
    expect(reports).toEqual([]);
    daemon.exit();
    expect(await ending).toEqual({ cause: "seat-exited" });
    const notice = "attach: blocked terminal CSI sequence (8 bytes)";
    expect(reports).toEqual([notice]);
    expect(transcript.indexOf(notice)).toBeGreaterThan(transcript.indexOf(TERMINAL_RESTORE));
  }),
);
