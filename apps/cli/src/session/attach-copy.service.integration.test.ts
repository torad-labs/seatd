import { describe, expect, test } from "bun:test";
import { inSession } from "./_attach-fixture.ts";
import { until } from "./_fake-terminal.ts";
import { bytesOfWrite, type StandInDaemon } from "./_stand-in-daemon.ts";
import { MOUSE_MODES_OFF } from "./seat-mouse-modes.policy.ts";
import { TERMINAL_RESTORE } from "./terminal-restore.policy.ts";

const ESC = "\u001b";
const PREFIX = "\u0001";
const INPUT_WAIT_MS = 100;
const OUTPUT_TURN_MS = 20;
const COPY_RESIZE = { cols: 100, rows: 30 };

function inputOf(daemon: StandInDaemon): string {
  return new TextDecoder().decode(
    Uint8Array.from(daemon.writes.flatMap((write) => Array.from(bytesOfWrite(write)))),
  );
}

test(
  "copy selection waits for complete CSI, OSC or DCS but allows visible text after a cancelled string",
  inSession(async (attach) => {
    for (const [head, tail] of [
      ["\u001b[?100", "2h"],
      ["\u001b]0;title", "\u0007"],
      ["\u001bPpayload", "\u001b\\"],
    ] as const) {
      const label = JSON.stringify(head);
      const { daemon, tty, ending } = await attach({ isViewport: false });
      daemon.output(head);
      await until(() => tty.written.join("").endsWith(head), `unfinished ${label}`);
      tty.type(`${PREFIX}[`);
      expect(tty.written.join(""), label).not.toContain(MOUSE_MODES_OFF);
      daemon.output(tail);
      await until(() => tty.written.join("").endsWith(MOUSE_MODES_OFF), `selection after ${label}`);
      expect(tty.written.join(""), label).toContain(head + tail + MOUSE_MODES_OFF);
      if (head.startsWith(`${ESC}]`) || head.startsWith(`${ESC}P`)) {
        tty.type(`${PREFIX}]`);
        daemon.output(head);
        await until(() => tty.written.join("").endsWith(head), `another ${label}`);
        daemon.output(`${ESC}[31mvisible`);
        await until(() => tty.written.join("").endsWith("visible"), "visible text after cancellation");
        tty.type(`${PREFIX}[`);
        await until(
          () => tty.written.join("").endsWith(`visible${MOUSE_MODES_OFF}`),
          `selection after ${label} cancellation`,
        );
      }
      tty.type(`${PREFIX}d`);
      expect(await ending, label).toEqual({ cause: "detached" });
      expect(inputOf(daemon), label).toBe("");
      expect(tty.written.at(-1), label).toBe(TERMINAL_RESTORE);
    }
  }),
);

test(
  "a gap cancels an unfinished OSC whether copy is requested before the gap or afterwards",
  inSession(async (attach) => {
    const { daemon, tty, ending } = await attach({ isViewport: false });
    daemon.output(`${ESC}]0;unfinished`);
    await until(() => tty.written.join("").endsWith("unfinished"), "the interrupted OSC");
    daemon.diverged();
    await until(() => tty.notices.length > 0, "the output-gap notice");
    tty.type(`${PREFIX}[`);
    await until(() => tty.written.join("").endsWith(MOUSE_MODES_OFF), "selection after cancellation");
    tty.type(`${PREFIX}]`);

    daemon.output(`${ESC}]0;unfinished`);
    await until(() => tty.written.join("").endsWith("unfinished"), "the next unfinished OSC");
    const pending = tty.written.join("");
    tty.type(`${PREFIX}[`);
    await Bun.sleep(OUTPUT_TURN_MS);
    expect(tty.written.join("")).toBe(pending);
    daemon.diverged();
    await until(() => tty.written.join("").endsWith(MOUSE_MODES_OFF), "the pending copy transition");
    tty.type(`${PREFIX}d`);
    expect(await ending).toEqual({ cause: "detached" });
  }),
);

test(
  "an Escape prefix preserves CSI keys and paste delimiters rather than reserving copy chords",
  inSession(async (attach) => {
    const { daemon, tty, ending, timers } = await attach({ isViewport: false, prefixChar: ESC });
    const input = `${ESC}[A${ESC}[200~copied text${ESC}d${ESC}[201~`;
    tty.type(input);
    timers.advance(INPUT_WAIT_MS);
    await until(() => inputOf(daemon) === input, "the unchanged terminal input");
    expect(tty.written.join("")).not.toContain(MOUSE_MODES_OFF);
    tty.type(`${ESC}d`);
    expect(await ending).toEqual({ cause: "detached" });
  }),
);

describe("local terminal copy mode", () => {
  test(
    "detaching from copy mode before the first paint restores the terminal without forwarding the chord",
    inSession(async (attach) => {
      const { daemon, tty, ending } = await attach({ isViewport: false });
      tty.type(`${PREFIX}[`);
      await until(() => tty.written.join("").includes(MOUSE_MODES_OFF), "terminal selection enabled");
      tty.type(`${PREFIX}d`);
      expect(await ending).toEqual({ cause: "detached" });
      expect(inputOf(daemon)).toBe("");
      expect(tty.written.at(-1)).toBe(TERMINAL_RESTORE);
    }),
  );
  test(
    "copy drains earlier keys, freezes output and defers resize without sending selection keys or starving replies",
    inSession(async (attach) => {
      const replyTimeoutMs = 100;
      const { daemon, tty, ending } = await attach({ isViewport: false, replyTimeoutMs });
      daemon.output(`${ESC}[?1002;1006hselect this text`);
      await until(() => tty.written.join("").includes("select this text"), "the text to copy");
      tty.type(`x${PREFIX}[`);
      await until(() => tty.written.join("").includes(MOUSE_MODES_OFF), "terminal selection enabled");
      const frozen = tty.written.join("");
      tty.resize(COPY_RESIZE);
      daemon.output("later output");
      tty.type(`${ESC}[A${ESC}[<64;1;1Mignored`);
      tty.type(`${ESC}[200~${PREFIX}]${PREFIX}d${ESC}[201~`);
      // Let already-readable output reach the paused pump before checking the frozen screen.
      await Bun.sleep(replyTimeoutMs * 2);
      expect(tty.isListening).toBe(true);
      expect(tty.written.join("")).toBe(frozen);
      expect(inputOf(daemon)).toBe("x");
      expect(daemon.resizes).not.toContainEqual({ ...COPY_RESIZE, isViewport: false });
      tty.type(`${PREFIX}]`);
      await until(() => daemon.resizes.some(({ cols }) => cols === COPY_RESIZE.cols), "the deferred resize");
      await until(() => tty.written.join("").includes("later output"), "output after leaving copy mode");
      // Leaving it hands the mouse back to the seat as the seat had it: button-event tracking, SGR reports.
      expect(tty.written.join("").slice(frozen.length)).toContain(
        `${MOUSE_MODES_OFF}${ESC}[?1002h${ESC}[?1006h`,
      );
      tty.type("typing again");
      await until(() => inputOf(daemon) === "xtyping again", "typing after copy mode");
      daemon.exit();
      expect(await ending).toEqual({ cause: "seat-exited" });
    }),
  );
});

test(
  "raw and viewport paste stays byte-exact at every input split",
  inSession(async (attach) => {
    for (const isViewport of [false, true]) {
      const { daemon, tty, ending, timers } = await attach({ isViewport });
      daemon.output("ready", undefined, { viewportInput: { col: 5, row: 3, mouseEncoding: "sgr" } });
      await until(() => tty.written.join("").includes("ready"), "the screen");
      const paste = `${ESC}[200~copied café\n${PREFIX}d${PREFIX}[${ESC}[<64;2;3M${ESC}[201~`;
      const bytes = new TextEncoder().encode(paste);
      let expected = "";
      for (let split = 0; split <= bytes.length; split += 1) {
        tty.type(bytes.subarray(0, split));
        timers.advance(INPUT_WAIT_MS);
        tty.type(bytes.subarray(split));
        timers.advance(INPUT_WAIT_MS);
        expected += paste;
        const expectedSoFar = expected;
        await until(
          () => inputOf(daemon) === expectedSoFar,
          `viewport=${isViewport} paste split at ${split}`,
        );
      }
      tty.type(`${PREFIX}d`);
      expect(await ending, String(isViewport)).toEqual({ cause: "detached" });
      expect(inputOf(daemon), String(isViewport)).toBe(expected);
    }
  }),
);
