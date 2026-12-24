import { describe, expect, test } from "bun:test";
import { createRioScreenEngineFactory } from "../../../feature-daemon/src/adapters/rio-screen/rio-screen.adapter.ts";
import { createFakeTerminal, until } from "../session/_fake-terminal.ts";
import { ALTERNATE_SCROLL_OFF } from "../session/seat-mouse-modes.policy.ts";
import { TERMINAL_RESTORE } from "../session/terminal-restore.policy.ts";
import { attachRun, ESC, isolated, SEAT, VIEWPORT } from "./_attach-run-fixtures.ts";

/** The rows of the fake terminal, and the rows the resize wiggle asks for to make the seat repaint. */
const ROWS = 24;
const WIGGLED_ROWS = 23;

/** The resizes the daemon has seen once the attach has repainted: the first, the wiggle and the way back. */
const RESIZES_AFTER_REPAINT = 3;
const NATIVE_GRID = { cols: 80, rows: 24 };

/**
 * `seatd attach --safe` and the viewport it attaches at, end to end against a stand-in daemon on a real unix
 * socket. The operator's terminal is a fake.
 */

const CHECKPOINTS = [
  { name: "a quiet seat's", modes: "", notices: [] },
  {
    name: "a mouse seat's",
    modes: `${ESC}[?1002;1006h${ESC}[?1049h${ESC}[?1007h${ESC}[?1h`,
    notices: [],
  },
  {
    name: "a focus-reporting seat's",
    modes: `${ESC}[?1004;1003;1015h${ESC}=`,
    notices: [
      "attach: blocked terminal CSI sequence (8 bytes)",
      "attach: blocked terminal ESC sequence (2 bytes)",
    ],
  },
] as const;
test(
  "native raw-safe attach restores each allowed input mode and names only blocked sequences",
  isolated(async (cleanups) => {
    const engines = createRioScreenEngineFactory({ libraryPath: undefined, scrollback: undefined });
    for (const { name, modes, notices } of CHECKPOINTS) {
      using seat = engines.create(NATIVE_GRID);
      using receiver = engines.create(NATIVE_GRID);
      using expected = engines.create(NATIVE_GRID);
      const encoder = new TextEncoder();
      seat.feed(encoder.encode(modes));
      // What --safe lets the program set: everything but focus reporting and the application keypad.
      expected.feed(encoder.encode(modes.replace("1004;", "").replace(`${ESC}=`, "")));
      // The person's terminal holds modes of its own before the attach, which the checkpoint puts right.
      receiver.feed(encoder.encode(`${ESC}[?1000;1005;1007h`));
      const tty = createFakeTerminal({
        onOutput: (bytes: string): void => {
          receiver.feed(encoder.encode(bytes));
        },
      });
      const { daemon, exit } = await attachRun({
        cleanups,
        tty,
        daemon: { inputModeSeed: seat.inputModes() },
        attach: { isRawTransport: true, isSafeRender: true },
      });
      await until(() => tty.written.length >= 2, `${name} mode checkpoint`);
      expect(receiver.inputModes(), name).toBe(expected.inputModes());
      daemon.exit();
      expect(await exit, name).toBe(0);
      expect(daemon.attachRequests, name).toEqual([{ seat: SEAT, inputModes: true }]);
      expect(tty.notices, name).toEqual([...notices]);
    }
  }),
);

describe("seatd attach --safe", () => {
  test(
    "viewport mode allows the cursor paint and removes the clipboard write that follows it",
    isolated(async (cleanups) => {
      const { daemon, tty, exit, errLines } = await attachRun({
        cleanups,
        attach: { isRawTransport: false, isSafeRender: true },
      });
      expect(daemon.attachRequests).toEqual([
        { seat: SEAT, viewport: { cols: 80, rows: 24 }, inputModes: true },
      ]);
      const paint = `${ESC}[1;1Hok${ESC}[0m${ESC}[K${ESC}[1;3H${ESC}[?25h`;
      daemon.output(paint);
      await until(() => tty.written.join("") === paint, "the allowed cursor paint");
      expect(tty.notices).toEqual([]);
      daemon.output(`a${ESC}]52;c;c2VjcmV0\u0007b`);
      daemon.exit();
      expect(await exit).toBe(0);
      expect(tty.written.join("")).toBe(`${paint}ab${TERMINAL_RESTORE}`);
      expect(errLines.map((entry) => entry.line)).toEqual([`[seat ${SEAT} exited]`]);
    }),
  );

  test(
    "composes with --raw: sanitized output, and a divergence repaired by the resize wiggle",
    isolated(async (cleanups) => {
      const { daemon, tty, exit, errLines } = await attachRun({
        cleanups,
        size: { cols: 600, rows: ROWS },
        attach: { isRawTransport: true, isSafeRender: true },
      });
      expect(daemon.attachRequests).toEqual([{ seat: SEAT, inputModes: true }]);
      await until(() => daemon.resizes.length === 1, "the initial resize");
      daemon.output(`a${ESC}[?9999hb`);
      daemon.diverged();
      await until(() => daemon.resizes.length === RESIZES_AFTER_REPAINT, "the repaint");
      daemon.exit();
      expect(await exit).toBe(0);
      expect(tty.written.join("")).toBe(`${ALTERNATE_SCROLL_OFF}ab\u0018${TERMINAL_RESTORE}`);
      expect(daemon.resizes.map((resize) => resize.rows)).toEqual([ROWS, WIGGLED_ROWS, ROWS]);
      // What --safe blocked is said once the terminal is back, so no line shifts the seat's screen meanwhile.
      expect(tty.notices).toEqual([
        "attach: output to this terminal was dropped, so the seat is asked to repaint",
        `attach: blocked terminal CSI sequence (${`${ESC}[?9999h`.length} bytes)`,
      ]);
      expect(errLines).toEqual([
        { line: `[seat ${SEAT} exited]`, isRawWhenPrinted: false, isRestoredWhenPrinted: true },
      ]);
    }),
  );
});

describe("seatd attach's viewport", () => {
  test(
    "a window narrower than a viewport may be still attaches as a crop, at the narrowest one",
    isolated(async (cleanups) => {
      const { daemon, tty, exit, errLines } = await attachRun({
        cleanups,
        attach: VIEWPORT,
        size: { cols: 1, rows: 24 },
      });
      expect(daemon.attachRequests).toEqual([
        { seat: SEAT, viewport: { cols: 2, rows: 24 }, inputModes: true },
      ]);
      await until(() => daemon.resizes.length === 1, "the initial resize");
      expect(daemon.resizes).toEqual([{ cols: 2, rows: 24, isViewport: true }]);
      expect(tty.notices).toEqual([
        "attach: the window is 1x24, and a viewport is 2x1 to 500x200 with at most 100,000 cells, so the seat is drawn at 2x24",
      ]);
      daemon.exit();
      expect(await exit).toBe(0);
      expect(errLines).toEqual([
        { line: `[seat ${SEAT} exited]`, isRawWhenPrinted: false, isRestoredWhenPrinted: true },
      ]);
    }),
  );

  test(
    "a window wider than a viewport may be attaches at the widest one, and follows the window from there",
    isolated(async (cleanups) => {
      const { daemon, tty, exit } = await attachRun({
        cleanups,
        attach: VIEWPORT,
        size: { cols: 600, rows: 60 },
      });
      expect(daemon.attaches).toEqual([{ cols: 500, rows: 60 }]);
      await until(() => daemon.resizes.length === 1, "the initial resize");
      tty.resize({ cols: 300, rows: 60 });
      await until(() => daemon.resizes.length === 2, "the window's resize");
      expect(daemon.resizes).toEqual([
        { cols: 500, rows: 60, isViewport: true },
        { cols: 300, rows: 60, isViewport: true },
      ]);
      expect(tty.notices).toHaveLength(1);
      daemon.exit();
      expect(await exit).toBe(0);
    }),
  );

  test(
    "--raw answers terminal queries and asks for no viewport, whatever the window's size",
    isolated(async (cleanups) => {
      const { daemon, exit } = await attachRun({
        cleanups,
        attach: { isRawTransport: true, isSafeRender: false },
        size: { cols: 600, rows: 60 },
      });
      expect(daemon.attachRequests).toEqual([{ seat: SEAT, inputModes: true, terminalReplies: true }]);
      daemon.exit();
      expect(await exit).toBe(0);
    }),
  );
});

/** What a read-only attach asks of the daemon: the seat's mode checkpoint always, and never that its terminal queries be answered. */
const READ_ONLY_REQUESTS = [
  { isRawTransport: false, isSafeRender: false, asked: { viewport: { cols: 80, rows: 24 } } },
  { isRawTransport: false, isSafeRender: true, asked: { viewport: { cols: 80, rows: 24 } } },
  { isRawTransport: true, isSafeRender: false, asked: {} },
  { isRawTransport: true, isSafeRender: true, asked: {} },
];

test(
  "read-only attaches see output and mode checkpoints but send no keys, mouse reports or terminal replies",
  isolated(async (cleanups) => {
    const clipboard = `${ESC}]52;c;c2VjcmV0\u0007`;
    for (const { isRawTransport, isSafeRender, asked } of READ_ONLY_REQUESTS) {
      const label = `raw=${isRawTransport} safe=${isSafeRender}`;
      const { daemon, tty, exit, errLines } = await attachRun({
        cleanups,
        attach: { isRawTransport, isSafeRender, isReadOnly: true },
      });
      // Every attach asks for the seat's mode checkpoint, --safe included, whose allowlist judges it.
      expect(daemon.attachRequests, label).toEqual([{ seat: SEAT, inputModes: true, ...asked }]);
      const drawn: string[] = [];
      if (isRawTransport) {
        drawn.push(ALTERNATE_SCROLL_OFF);
      }
      // Only --safe keeps the seat's clipboard write from the person's terminal.
      let line = `still${clipboard} visible`;
      if (isSafeRender) {
        line = "still visible";
      }
      drawn.push(line);
      daemon.output(`still${clipboard} visible`);
      await until(() => tty.written.includes(line), `live output ${label}`);
      tty.type(`do not type this\r${ESC}[<64;10;5M\u0001`);
      tty.type("d");
      expect(await exit, label).toBe(0);
      expect(daemon.writes, label).toEqual([]);
      expect(tty.written, label).toEqual([...drawn, TERMINAL_RESTORE]);
      expect(tty.isRaw, label).toBe(false);
      expect(errLines, label).toEqual([
        { line: `[detached (from seat ${SEAT})]`, isRawWhenPrinted: false, isRestoredWhenPrinted: true },
      ]);
    }
  }),
);
