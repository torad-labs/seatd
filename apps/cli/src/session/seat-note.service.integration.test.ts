import { describe, expect, test } from "bun:test";
import type { JsonObject } from "@seatd/protocol/json-value.types";
import type { SeatLaunchSection } from "@seatd/protocol/seat-launch";
import { createRioScreenEngineFactory } from "../../../feature-daemon/src/adapters/rio-screen/rio-screen.adapter.ts";
import type { ScreenEngine } from "../../../feature-daemon/src/features/screen/screen-engine-factory.port.ts";
import { type Attach, type Attached, inSession } from "./_attach-fixture.ts";
import { createFakeTerminal, until } from "./_fake-terminal.ts";
import { SEAT_NOTE_QUIET_MS } from "./seat-note.service.ts";

/**
 * The note a raw attach draws on a quiet seat (`seat-note.policy.ts`), read off a real screen engine fed every byte
 * the operator's terminal was sent: it shows in the empty bottom with the program's cursor where it was, and is gone
 * before the program's next bytes land, so the terminal shows what the seat's own screen does.
 */

const WINDOW = { cols: 80, rows: 24 };
const STARTED_AT = 1_795_000_000_000;
/** Fourteen minutes. */
const RAN_FOR_MS = 840_000;
const NOW: number = STARTED_AT + RAN_FOR_MS;
const WARNINGS = "shield: warning one\r\nsplice: warning two\r\n";
const WARNING_ROWS = ["shield: warning one", "splice: warning two"];
const NOTE_ROWS = 3;
const NOTE_ORIGIN = /^ {2}in \/w\/checkd · started by seat campaign-lead · 14m ago, at \d\d:\d\d:\d\d$/u;
const ENGINES = createRioScreenEngineFactory({ libraryPath: undefined, scrollback: undefined });
const encoder = new TextEncoder();
const ESC = "\u001b";
const CSI = `${ESC}[`;
/** Where the program saved its cursor: the first row's fifth column, zero-based. */
const SAVED_AT = { col: 4, row: 0 };
/** Long enough for a note the look decided to draw to reach the terminal over the local socket. */
const LOOK_SETTLE_MS = 50;

const LAUNCH: SeatLaunchSection = {
  argv: ["/usr/bin/claude", "--print", "review the diff"],
  isArgvCut: false,
  workDir: "/w/checkd",
  requester: "seat:campaign-lead",
  startedAt: STARTED_AT,
};

/** The seat's screen as `readScreen` answers it: rows right-trimmed, joined by `\n`, ending in one. */
function screenOf(rows: readonly string[]): JsonObject {
  const all = [...rows, ...Array.from({ length: WINDOW.rows - rows.length }, () => "")];
  return { frame: `${all.join("\n")}\n`, hash: "quiet" };
}

/**
 * A raw attach to a seat that drew two warnings and went quiet, the terminal's bytes fed to `receiver`, which stands
 * for what the operator sees; it returns once the note is drawn.
 */
async function notedSeat(attach: Attach, receiver: ScreenEngine): Promise<Attached> {
  const tty = createFakeTerminal({
    onOutput: (bytes: string): void => {
      receiver.feed(encoder.encode(bytes));
    },
  });
  const attached = await attach({
    tty,
    isViewport: false,
    launch: LAUNCH,
    now: () => NOW,
    daemon: { answers: { readScreen: screenOf(WARNING_ROWS) } },
  });
  attached.daemon.output(WARNINGS);
  await until(() => receiver.frame().includes("warning two"), "the seat's warnings");
  attached.timers.advance(SEAT_NOTE_QUIET_MS);
  await until(() => receiver.frame().includes("seatd · agent-1"), "the note");
  return attached;
}

/** Keeps the receiving screen alive until `inSession` finishes restoring the terminal on teardown. */
function inScreenSession(
  body: (attach: Attach, receiver: ScreenEngine) => Promise<void>,
): () => Promise<void> {
  return async (): Promise<void> => {
    using receiver = ENGINES.create(WINDOW);
    await inSession((attach) => body(attach, receiver))();
  };
}

describe("a raw attach to a seat whose program draws nothing", () => {
  test(
    "draws what the seat runs in its empty bottom and leaves the program's cursor where it was",
    inScreenSession(async (attach, receiver) => {
      // The cursor the warnings left, which is where the program writes next.
      const cursor = { col: 0, row: WARNING_ROWS.length };
      await notedSeat(attach, receiver);
      const rows = receiver.frame().split("\n");
      expect(rows.slice(WINDOW.rows - NOTE_ROWS, WINDOW.rows)).toEqual([
        "seatd · agent-1",
        "  runs /usr/bin/claude --print 'review the diff'",
        expect.stringMatching(NOTE_ORIGIN),
      ]);
      expect(rows.slice(WARNING_ROWS.length, WINDOW.rows - NOTE_ROWS).every((row) => row === "")).toBe(true);
      expect(receiver.cursor()).toEqual(cursor);
    }),
  );

  test(
    "erases the note before the seat's next bytes, so the terminal shows the seat's own screen",
    inScreenSession(async (attach, receiver) => {
      const { daemon } = await notedSeat(attach, receiver);
      daemon.output("the review\r\n");
      await until(() => receiver.frame().includes("the review"), "the seat's result");
      expect(receiver.frame()).not.toContain("seatd ·");
      expect(
        receiver
          .frame()
          .split("\n")
          .slice(0, WARNING_ROWS.length + 1),
      ).toEqual([...WARNING_ROWS, "the review"]);
    }),
  );
});

describe("a raw attach to a quiet seat whose program saved its cursor", () => {
  test(
    "draws no note, so the program's own restore lands where it saved",
    inScreenSession(async (attach, receiver) => {
      const tty = createFakeTerminal({
        onOutput: (bytes: string): void => {
          receiver.feed(encoder.encode(bytes));
        },
      });
      let isScreenRead = false;
      const answers = {
        get readScreen(): JsonObject {
          isScreenRead = true;
          return screenOf(WARNING_ROWS);
        },
      };
      const { daemon, timers } = await attach({
        tty,
        isViewport: false,
        launch: LAUNCH,
        now: () => NOW,
        daemon: { answers },
      });
      // The program saves its cursor on the first warning's fifth column, then writes on below it and goes quiet.
      daemon.output(`${WARNINGS}${CSI}1;5H${ESC}7${CSI}3;1H`);
      await until(
        () => receiver.cursor().row === WARNING_ROWS.length,
        "the program's cursor below its warnings",
      );
      timers.advance(SEAT_NOTE_QUIET_MS);
      await until(() => isScreenRead, "the note's look at the seat's screen");
      await Bun.sleep(LOOK_SETTLE_MS);
      expect(receiver.frame()).not.toContain("seatd ·");
      daemon.output(`${ESC}8`);
      await until(() => receiver.cursor().row === 0, "the program's restore");
      expect(receiver.cursor()).toEqual(SAVED_AT);
    }),
  );
});

describe("a raw attach that leaves the seat's screen to the seat", () => {
  test(
    "waits until the seat has drawn nothing for a while, each chunk starting the wait again",
    inSession(async (attach) => {
      const tty = createFakeTerminal();
      const { daemon, timers, client } = await attach({
        tty,
        isViewport: false,
        launch: LAUNCH,
        daemon: { answers: { readScreen: screenOf(["tick"]) } },
      });
      timers.advance(SEAT_NOTE_QUIET_MS - 1);
      daemon.output("tick\r\n");
      await until(() => tty.written.some((segment) => segment.includes("tick")), "the seat's output");
      timers.advance(SEAT_NOTE_QUIET_MS - 1);
      expect((await client.readScreen("agent-1")).ok).toBe(true);
      await Bun.sleep(0);
      expect(tty.written.join("")).not.toContain("seatd ·");
      timers.advance(1);
      await until(() => tty.written.join("").includes("seatd · agent-1"), "the note once the seat is quiet");
    }),
  );

  test(
    "draws nothing where the seat's bottom rows hold text",
    inSession(async (attach) => {
      const tty = createFakeTerminal();
      const filled = Array.from({ length: WINDOW.rows }, (_, index) => `line ${index}`);
      const { timers, client } = await attach({
        tty,
        isViewport: false,
        launch: LAUNCH,
        daemon: { answers: { readScreen: screenOf(filled) } },
      });
      timers.advance(SEAT_NOTE_QUIET_MS);
      expect((await client.readScreen("agent-1")).ok).toBe(true);
      await Bun.sleep(0);
      expect(tty.written.join("")).not.toContain("seatd ·");
    }),
  );

  test(
    "a viewport attach draws no note, since the daemon paints its rows",
    inSession(async (attach) => {
      const tty = createFakeTerminal();
      const { timers, client } = await attach({
        tty,
        launch: LAUNCH,
        daemon: { answers: { readScreen: screenOf([]) } },
      });
      timers.advance(SEAT_NOTE_QUIET_MS);
      expect((await client.readScreen("agent-1")).ok).toBe(true);
      await Bun.sleep(0);
      expect(tty.written.join("")).not.toContain("seatd ·");
    }),
  );
});
