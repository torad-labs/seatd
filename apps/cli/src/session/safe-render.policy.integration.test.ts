import { expect, test } from "bun:test";
import { createRioScreenEngineFactory } from "../../../feature-daemon/src/adapters/rio-screen/rio-screen.adapter.ts";
import type { ViewportPaint } from "../../../feature-daemon/src/features/screen/screen.types.ts";
import type { ScreenEngine } from "../../../feature-daemon/src/features/screen/screen-engine-factory.port.ts";
import { paintViewport } from "../../../feature-daemon/src/features/screen/viewport.policy.ts";
import { inSession } from "./_attach-fixture.ts";
import { createFakeTerminal, until } from "./_fake-terminal.ts";
import { ALTERNATE_SCROLL_OFF } from "./seat-mouse-modes.policy.ts";
import { TERMINAL_RESTORE } from "./terminal-restore.policy.ts";
import { SAFE_FULL_RESET } from "./terminal-units.policy.ts";

const ESC = "\u001b";
const GRID = { cols: 80, rows: 24 };
const BLOCKED_FAMILY = /terminal (?<family>\w+)/u;
const TRANSPORTS = [
  { name: "viewport", isViewport: true, mouseOn: "" },
  { name: "raw", isViewport: false, mouseOn: ALTERNATE_SCROLL_OFF },
] as const;

/** Capture the real native state through the same paint generator the daemon uses. */
function paintOf(source: ScreenEngine): ViewportPaint {
  return paintViewport(
    {
      grid: GRID,
      frame: source.frame(),
      cells: source.cells(),
      cursor: source.cursor(),
      modes: source.modes(),
      inputModes: source.inputModes(),
    },
    GRID,
    { shouldRestoreInputModes: true },
  );
}

test(
  "a real native viewport paint restores the receiver grid and cursor without notices, including split checkpoints",
  inSession(async (attach) => {
    const engines = createRioScreenEngineFactory({ libraryPath: undefined, scrollback: undefined });
    const encoder = new TextEncoder();
    using source = engines.create(GRID);
    using receiver = engines.create(GRID);
    source.feed(encoder.encode(`${ESC}[2;2Hnative 界${ESC}[5;10H`));
    const tty = createFakeTerminal({
      onOutput: (bytes: string): void => {
        receiver.feed(encoder.encode(bytes));
      },
    });
    const { daemon, ending, reports } = await attach({ tty, isSafeRender: true });
    const paint = paintOf(source);
    daemon.output(paint.bytes, undefined, {
      viewportInput: paint.viewportInput,
      viewportPaint: "complete",
    });
    await until(() => tty.written.length > 0, "the native paint");
    expect(reports).toEqual([]);
    expect(receiver.frame()).toBe(source.frame());
    expect(receiver.cursor()).toEqual({ col: 9, row: 4 });

    source.feed(encoder.encode(`${ESC}[?1;1000;1004;1006;2004h${ESC}=${ESC}[20h${ESC}[3;4Hchanged`));
    const changed = paintOf(source);
    const split = changed.bytes.lastIndexOf(`${ESC}[?1004h`) + ESC.length;
    daemon.output(changed.bytes.slice(0, split), undefined, { viewportPaint: "start" });
    const parameterSplit = split + "[?10".length;
    daemon.output(changed.bytes.slice(split, parameterSplit));
    daemon.output(changed.bytes.slice(parameterSplit), undefined, {
      viewportPaint: "end",
      viewportInput: changed.viewportInput,
    });
    await until(
      () => tty.written.length > 1 && tty.written.at(-1)?.endsWith(`${ESC}[?25h`) === true,
      "the complete paint",
    );
    expect(reports).toEqual([]);
    expect(receiver.frame()).toBe(source.frame());
    expect(receiver.cursor()).toEqual(source.cursor());
    expect(receiver.inputModes()).toBe(source.inputModes());
    receiver.feed(encoder.encode(`${ESC}[?1$p${ESC}[?1000$p${ESC}[?1004$p${ESC}[?2004$p`));
    expect(new TextDecoder().decode(receiver.takeReplies())).toBe(
      `${ESC}[?1;1$y${ESC}[?1000;1$y${ESC}[?1004;1$y${ESC}[?2004;1$y`,
    );
    daemon.exit();
    expect(await ending).toEqual({ cause: "seat-exited" });
  }),
);

test(
  "legacy viewport paints without boundary metadata still render without warnings",
  inSession(async (attach) => {
    const { daemon, tty, ending, reports } = await attach({ isSafeRender: true });
    const legacy = `${ESC}[1;1H${ESC}[32mold${ESC}[0m${ESC}[K${ESC}[1;4H${ESC}[?25h${ESC}[?2004h`;
    daemon.output(legacy);
    daemon.exit();
    expect(await ending).toEqual({ cause: "seat-exited" });
    expect(tty.written).toEqual([legacy, TERMINAL_RESTORE]);
    expect(reports).toEqual([]);
  }),
);

for (const transport of TRANSPORTS) {
  test(
    `arbitrary controls stay blocked on ${transport.name}, even with generated paint metadata`,
    inSession(async (attach) => {
      const { daemon, tty, ending, reports } = await attach({
        isViewport: transport.isViewport,
        isSafeRender: true,
      });
      daemon.output(
        `${ESC}[?9999;2026h${ESC}[?9999h${ESC}[6n${ESC}]52;c;secret\u0007${ESC}cvisible`,
        undefined,
        {
          viewportPaint: "complete",
        },
      );
      // A completed paint grants no mode permission to the next ordinary frame. Raw output never gains it.
      daemon.output(`${ESC}[?1004`);
      daemon.output(`h${ESC}=${ESC}[20hafter`);
      daemon.output(` before${ESC}]52;c;c2VjcmV0\u0007${ESC}[1;31mred${ESC}[0mafter`);
      daemon.output(`${ESC}]52;c;again\u0007`);
      daemon.exit();
      expect(await ending).toEqual({ cause: "seat-exited" });
      // The full reset is no control a seat may send, but its stand-in, the allowlist's own resets, is drawn.
      expect(tty.written.join("")).toBe(
        `${transport.mouseOn}${SAFE_FULL_RESET}visibleafter before${ESC}[1;31mred${ESC}[0mafter${TERMINAL_RESTORE}`,
      );
      expect(reports.join("\n")).not.toContain("c2VjcmV0");
      expect(reports.join("\n")).not.toContain("secret");
      expect(reports.map((line) => line.match(BLOCKED_FAMILY)?.groups?.family)).toEqual([
        "CSI",
        "OSC",
        "ESC",
      ]);
    }),
  );
}

test(
  "raw split sequences retain continuity even when a frame carries viewport metadata",
  inSession(async (attach) => {
    const { daemon, tty, ending, reports } = await attach({ isViewport: false, isSafeRender: true });
    daemon.output(`${ESC}[31`, undefined, { viewportPaint: "complete" });
    daemon.output("mred");
    daemon.exit();
    expect(await ending).toEqual({ cause: "seat-exited" });
    expect(tty.written.join("")).toBe(`${ALTERNATE_SCROLL_OFF}${ESC}[31mred${TERMINAL_RESTORE}`);
    expect(reports).toEqual([]);
  }),
);
