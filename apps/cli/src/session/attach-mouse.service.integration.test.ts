import { expect, test } from "bun:test";
import { createRioScreenEngineFactory } from "../../../daemon/src/adapters/rio-screen/rio-screen.adapter.ts";
import { inSession } from "./_attach-fixture.ts";
import { createFakeTerminal, until } from "./_fake-terminal.ts";
import { bytesOfWrite } from "./_stand-in-daemon.ts";
import { ALTERNATE_SCROLL_OFF } from "./seat-mouse-modes.policy.ts";
import { TERMINAL_RESTORE } from "./terminal-restore.policy.ts";
import { SAFE_FULL_RESET } from "./terminal-units.policy.ts";

/**
 * The mouse on the seat's own byte stream, as with the program running in the person's terminal: the
 * attach against the real client over a real unix socket, with the daemon and the terminal as stand-ins.
 */

const ESC = "\u001b";
const GRID = { cols: 80, rows: 24 };

test(
  "raw mouse reports go through intact without buffering a partial report or swallowing a detach",
  inSession(async (attach) => {
    const { daemon, tty, ending } = await attach({ isViewport: false });
    const reports = `a${ESC}[<64;10;5M${ESC}[<65;10;5Mb${ESC}[<0;3;4M${ESC}[<0;3;4mc${ESC}[M #!${ESC}[32;300;9M`;
    const first = `${reports}${ESC}[<64;1`;
    tty.type(first);
    await until(() => daemon.writes.length === 1, "the whole read, including an unfinished wheel report");
    expect(bytesOfWrite(daemon.writes[0] ?? { bytes: "", encoding: undefined })).toEqual(
      new TextEncoder().encode(first),
    );
    tty.type("0;5M\u0001d");
    expect(await ending).toEqual({ cause: "detached" });
    expect(daemon.writes.map((write) => write.bytes)).toEqual([first, "0;5M"]);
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
      // A raw terminal must also receive the scroll correction after the seat's full reset.
      expect(await ending).toEqual({ cause: "seat-exited" });
      let restored = `${reset}${ALTERNATE_SCROLL_OFF}`;
      if (isSafeRender) {
        restored = `${SAFE_FULL_RESET}fresh`;
      }
      expect(tty.written.join("")).toBe(`${ALTERNATE_SCROLL_OFF}${modes}${restored}${TERMINAL_RESTORE}`);
    }),
  );
}

test(
  "the scroll correction after a full reset waits for the end of a sequence the seat's read cut",
  inSession(async (attach) => {
    const { daemon, tty, ending } = await attach({ isViewport: false });
    const chunks = [`${ESC}cfresh${ESC}[3`, "1mred", `${ESC}c${ESC}]0;ti`, "t", "le\u0007done"];
    for (const chunk of chunks) {
      daemon.output(chunk);
    }
    daemon.exit();
    expect(await ending).toEqual({ cause: "seat-exited" });
    expect(tty.written.join("")).toBe(
      `${ALTERNATE_SCROLL_OFF}${chunks.slice(0, 2).join("")}${ALTERNATE_SCROLL_OFF}${chunks.slice(2).join("")}${ALTERNATE_SCROLL_OFF}${TERMINAL_RESTORE}`,
    );
  }),
);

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
