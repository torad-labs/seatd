import { describe, expect, test } from "bun:test";
import { createRioScreenEngineFactory } from "../../../feature-daemon/src/adapters/rio-screen/rio-screen.adapter.ts";
import type { ViewportPaint } from "../../../feature-daemon/src/features/screen/screen.types.ts";
import type { ScreenEngine } from "../../../feature-daemon/src/features/screen/screen-engine-factory.port.ts";
import { paintViewport } from "../../../feature-daemon/src/features/screen/viewport.policy.ts";
import { inSession } from "./_attach-fixture.ts";
import { createFakeTerminal, until } from "./_fake-terminal.ts";
import type { StandInDaemon } from "./_stand-in-daemon.ts";
import { ALTERNATE_SCROLL_OFF } from "./seat-mouse-modes.policy.ts";
import { TERMINAL_RESTORE } from "./terminal-restore.policy.ts";

/**
 * What reaches the operator's terminal, and what keeps it behind or safe: the attach against the real
 * client over a real unix socket, with the daemon and the operator's terminal as the two stand-in edges
 * (`_attach-fixture.ts`).
 */

const ESC = "\u001b";
const CANONICAL = { cols: 100, rows: 30 };
const VIEW = { cols: 80, rows: 24 };

function paintOf(source: ScreenEngine): ViewportPaint {
  return paintViewport(
    {
      grid: CANONICAL,
      frame: source.frame(),
      cells: source.cells(),
      cursor: source.cursor(),
      modes: source.modes(),
      inputModes: source.inputModes(),
    },
    VIEW,
    { shouldRestoreInputModes: true },
  );
}

test(
  "a native crop accepted below high water keeps mouse input suppressed until the receiver gets the paint",
  inSession(async (attach) => {
    const engines = createRioScreenEngineFactory({ libraryPath: undefined, scrollback: undefined });
    const encoder = new TextEncoder();
    using source = engines.create(CANONICAL);
    using receiver = engines.create(VIEW);
    const tty = createFakeTerminal({
      onOutput: (bytes: string): void => {
        receiver.feed(encoder.encode(bytes));
      },
    });
    const { daemon, ending } = await attach({ tty, isSafeRender: true });
    source.feed(encoder.encode(`${ESC}[?1000;1006hold`));
    const first = paintOf(source);
    daemon.output(first.bytes, undefined, { viewportPaint: "complete", viewportInput: first.viewportInput });
    await until(() => receiver.frame().includes("old"), "the initial native crop");
    tty.delayOutput();
    source.feed(encoder.encode(`${ESC}[30;99Hxy`));
    const next = paintOf(source);
    expect(next.viewportInput).toEqual({ col: 20, row: 6, mouseEncoding: "sgr" });
    daemon.output(next.bytes, undefined, { viewportPaint: "complete", viewportInput: next.viewportInput });
    await until(() => tty.written.length >= 2, "the accepted but undelivered paint");
    expect(receiver.frame()).toContain("old");
    tty.type(`${ESC}[<0;1;1Mlive`);
    await until(
      () => daemon.writes.some((write) => write.bytes.endsWith("live")),
      "ordinary input during receipt delay",
    );
    expect(daemon.writes.map((write) => write.bytes).join("")).toBe("live");
    daemon.output(`${ESC}[0m`);
    tty.completeOutput();
    await until(() => tty.written.at(-1) === `${ESC}[0m`, "the completion boundary to release output reads");
    expect(receiver.frame()).toContain("xy");
    expect(receiver.frame()).not.toContain("old");
    expect(receiver.cursor()).toEqual({ col: 79, row: 23 });
    tty.type(`${ESC}[<0;79;24M`);
    await until(() => daemon.writes.length === 2, "a click on the completed native crop");
    expect(daemon.writes.map((write) => write.bytes).join("")).toBe(`live${ESC}[<0;99;30M`);
    daemon.exit();
    expect(await ending).toEqual({ cause: "seat-exited" });
  }),
);

test(
  "a detach during below-threshold output completes only the queued paint and final restore",
  inSession(async (attach) => {
    const { daemon, tty, ending } = await attach();
    tty.delayOutput();
    daemon.output("paint", undefined, {
      viewportPaint: "complete",
      viewportInput: { col: 50, row: 30, mouseEncoding: "sgr" },
    });
    daemon.output("future");
    await until(() => tty.written.length > 0, "the pending paint");
    tty.signal();
    await until(() => !tty.isRaw, "the detach");
    tty.completeOutput();
    expect(await ending).toEqual({ cause: "detached" });
    expect(tty.written).toEqual(["paint", TERMINAL_RESTORE]);
  }),
);

test(
  "a viewport without a completed paint suppresses mouse reports while ordinary keys stay live",
  inSession(async (attach) => {
    const { daemon, tty, ending } = await attach({ isViewport: true });
    tty.type(`${ESC}[<64;10;5Mlive`);
    await until(() => daemon.writes.length === 1, "the keys");
    expect(daemon.writes[0]?.bytes).toBe("live");
    daemon.exit();
    expect(await ending).toEqual({ cause: "seat-exited" });
    expect(tty.written).toEqual([TERMINAL_RESTORE]);
  }),
);

/** The two ways a seat's output travels, and what a `--raw` attach writes to the terminal ahead of it. */
const TRANSPORTS = [
  { name: "viewport", isViewport: true, mouseOn: "" },
  { name: "raw", isViewport: false, mouseOn: ALTERNATE_SCROLL_OFF },
] as const;

/** A clipboard write between text and a colour change: only the clipboard write is hostile. */
const HOSTILE = `before${ESC}]52;c;c2VjcmV0\u0007${ESC}[1;31mred${ESC}[0mafter`;

describe("--safe on each transport", () => {
  for (const transport of TRANSPORTS) {
    test(
      `drops a clipboard write on the ${transport.name} transport and says so once`,
      inSession(async (attach) => {
        const { daemon, tty, ending, reports } = await attach({
          isViewport: transport.isViewport,
          isSafeRender: true,
        });
        daemon.output(HOSTILE);
        daemon.output(`${ESC}]52;c;again\u0007`);
        daemon.exit();
        expect(await ending).toEqual({ cause: "seat-exited" });
        expect(tty.written.join("")).toBe(
          `${transport.mouseOn}before${ESC}[1;31mred${ESC}[0mafter${TERMINAL_RESTORE}`,
        );
        expect(reports.filter((line) => line.includes("blocked terminal OSC"))).toHaveLength(1);
        expect(reports.join("\n")).not.toContain("c2VjcmV0");
      }),
    );
  }
});

describe("--safe and what it leaves alone", () => {
  test(
    "without --safe the seat's bytes reach the terminal untouched",
    inSession(async (attach) => {
      const { daemon, tty, ending, reports } = await attach();
      daemon.output(HOSTILE);
      daemon.exit();
      expect(await ending).toEqual({ cause: "seat-exited" });
      expect(tty.written.join("")).toBe(HOSTILE + TERMINAL_RESTORE);
      expect(reports).toEqual([]);
    }),
  );

  test(
    "a sequence torn by dropped output does not swallow the repaint after it",
    inSession(async (attach) => {
      const { daemon, tty, ending } = await attach({ isSafeRender: true });
      daemon.output(`${ESC}]52;c;`);
      daemon.diverged();
      daemon.output("repainted");
      daemon.exit();
      expect(await ending).toEqual({ cause: "seat-exited" });
      expect(tty.written.join("")).toBe(`repainted${TERMINAL_RESTORE}`);
    }),
  );

  test(
    "the terminal restore is the client's own, so the sanitizer never drops a byte of it",
    inSession(async (attach) => {
      const { daemon, tty, ending, reports } = await attach({ isSafeRender: true });
      daemon.exit();
      expect(await ending).toEqual({ cause: "seat-exited" });
      expect(tty.written).toEqual([TERMINAL_RESTORE]);
      expect(reports).toEqual([]);
    }),
  );
});

/** The seat prints this many chunks of this many characters each (64 KiB), which a terminal that is behind cannot take. */
const FLOOD_CHUNKS = 100;
const CHUNK_CHARACTERS = 65_536;

/** These tests move a flood through a real socket, which takes longer than the default allows. */
const FLOOD_TEST_TIMEOUT_MS = 10_000;

/** A beat long enough to see that a terminal that is behind is handed nothing more. */
const BEHIND_BEAT_MS = 50;

const chunk = (index: number): string => `<${index}>${"x".repeat(CHUNK_CHARACTERS)}`;

function flood(daemon: StandInDaemon): void {
  for (let index = 0; index < FLOOD_CHUNKS; index += 1) {
    daemon.output(chunk(index));
  }
}

describe("a terminal that falls behind", () => {
  test(
    "the session stops reading, so what the seat prints waits in the daemon, and once the terminal catches up all of it arrives in order",
    inSession(async (attach) => {
      const { daemon, tty, ending } = await attach();
      tty.stall();
      flood(daemon);
      await until(
        () => tty.written.length === 1 && daemon.unsentBytes > 0,
        "the first frame and the daemon's socket to back up",
      );
      // While the terminal is behind, it is handed nothing more, and the rest stays on the daemon's side.
      await Bun.sleep(BEHIND_BEAT_MS);
      expect(tty.written).toEqual([chunk(0)]);
      expect(daemon.unsentBytes).toBeGreaterThan(0);
      tty.catchUp();
      await until(() => tty.written.length === FLOOD_CHUNKS, "everything the seat printed");
      expect(tty.written.join("")).toBe(
        Array.from({ length: FLOOD_CHUNKS }, (_unused, index) => chunk(index)).join(""),
      );
      expect(daemon.unsentBytes).toBe(0);
      daemon.exit();
      expect(await ending).toEqual({ cause: "seat-exited" });
    }),
    FLOOD_TEST_TIMEOUT_MS,
  );

  test(
    "a detach while the terminal is behind waits only for what the terminal was already given",
    inSession(async (attach) => {
      const { daemon, tty, ending } = await attach();
      tty.stall();
      flood(daemon);
      await until(
        () => tty.written.length === 1 && daemon.unsentBytes > 0,
        "the first frame and the daemon's socket to back up",
      );
      tty.type("\u0001d");
      await until(() => !tty.isRaw, "the detach");
      tty.catchUp();
      expect(await ending).toEqual({ cause: "detached" });
      expect(tty.written).toEqual([chunk(0), TERMINAL_RESTORE]);
    }),
    FLOOD_TEST_TIMEOUT_MS,
  );
});
