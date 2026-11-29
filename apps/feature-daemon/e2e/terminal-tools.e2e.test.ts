import { afterEach, expect, test } from "@seatd/host/_seated-tests";
import type { JsonObject } from "@seatd/protocol/json-value.types";
import { readLogOutputResult } from "@seatd/protocol/verb-output-log";
import { readSpawnResult } from "@seatd/protocol/verb-results-spawn";
import { readStyledScreenResult } from "@seatd/protocol/verb-styled-screen";
import type { SimScript } from "#adapters/sim-backend/sim-backend.adapter.ts";
import type { ProcessSpec } from "#features/seats/seat-launcher.port.ts";
import { createCleanups } from "./_cleanups.ts";
import { createRecording, recordingLauncher, scriptOf, unwrap } from "./_harness.ts";

const SGR_PARAMETERS = /^\[[0-9;]*m/u;
const cleanups = createCleanups();
afterEach(cleanups.runAll);

test("styled capture retains dim prompt evidence and the plain frame identity across generated Unicode text", async () => {
  const recording = createRecording();
  const controlEscape = "\u001b";
  const words = ["é", "中", "🙂"];
  const chunks = words.map(
    (word: string): string => `${controlEscape}[2m${word}${controlEscape}[0m typed\r\n`,
  );
  const daemon = await cleanups.startDaemon({
    launcher: recordingLauncher(recording, { scriptFor: scriptOf(chunks) }),
  });
  unwrap(await daemon.host.spawn({ seat: "styled", provider: "claude" }));
  for (const word of words) {
    unwrap(await daemon.host.write({ seat: "styled", bytes: "next\n" }));
    const styled = unwrap(
      await daemon.host.call("readStyledScreen", {
        args: { seat: "styled" },
        read: readStyledScreenResult,
      }),
    );
    const plain = unwrap(await daemon.host.readScreen("styled"));
    if (!("frame" in plain)) {
      throw new Error("An unconditional screen read omitted the frame.");
    }
    expect(styled.hash).toBe(plain.hash);
    expect(styled.text).toContain(word);
    const plainText = styled.text
      .split(controlEscape)
      .map((part: string): string => part.replace(SGR_PARAMETERS, ""))
      .join("");
    expect(plainText).toBe(plain.frame);
    expect(styled.text).not.toBe(plain.frame);
  }
});

const INITIAL_GRID = { cols: 200, rows: 50 };
const LONG_OUTPUT_COLUMNS = 120;
const OUTPUT_ROWS = 40;
const INVALID_GRIDS: readonly JsonObject[] = [
  { cols: INITIAL_GRID.cols },
  { rows: INITIAL_GRID.rows },
  { cols: 0, rows: INITIAL_GRID.rows },
  { cols: INITIAL_GRID.cols, rows: 0 },
  { cols: INITIAL_GRID.cols, rows: "50" },
  { cols: null, rows: null },
];

test("the program and its first screen see the requested initial grid, including an unchanged respawn", async () => {
  const recording = createRecording();
  const longLine = `${"x".repeat(LONG_OUTPUT_COLUMNS)}END`;
  const rows = Array.from({ length: OUTPUT_ROWS }, (_, index) => `row-${index}`).join("\r\n");
  const daemon = await cleanups.startDaemon({
    launcher: recordingLauncher(recording, {
      scriptFor: (spec: ProcessSpec): SimScript => ({
        turns: [
          {
            output: new TextEncoder().encode(
              `size:${spec.size.cols}x${spec.size.rows}\r\n${longLine}\r\n${rows}`,
            ),
            exitCode: undefined,
          },
        ],
      }),
    }),
  });
  for (const verb of ["spawn", "respawn"] as const) {
    const args: JsonObject = { seat: "initial-grid" };
    if (verb === "spawn") {
      Object.assign(args, { provider: "claude", ...INITIAL_GRID });
    }
    unwrap(await daemon.host.call(verb, { args, read: readSpawnResult }));
    unwrap(await daemon.host.write({ seat: "initial-grid", bytes: "show initial geometry\n" }));
    const screen = unwrap(await daemon.host.readScreen("initial-grid"));
    if (!("frame" in screen)) {
      throw new Error("An unconditional initial screen read omitted its frame.");
    }
    expect(screen.frame).toContain("size:200x50");
    expect(screen.frame).toContain(longLine);
    expect(screen.frame).toContain("row-0");
    expect(screen.frame).toContain("row-39");
  }
});

test("an incomplete or invalid initial grid refuses admission without starting a terminal", async () => {
  const daemon = await cleanups.startDaemon();
  for (const grid of INVALID_GRIDS) {
    const result = await daemon.host.call("spawn", {
      args: { seat: "invalid-grid", provider: "claude", ...grid },
      read: readSpawnResult,
    });
    expect(result.ok).toBe(false);
    expect(unwrap(await daemon.host.list()).seats).toEqual([]);
  }
});

test("invalid respawn geometry leaves the existing terminal process untouched", async () => {
  const daemon = await cleanups.startDaemon();
  const original = unwrap(await daemon.host.spawn({ seat: "live-grid", provider: "claude" }));
  for (const grid of INVALID_GRIDS) {
    const result = await daemon.host.call("respawn", {
      args: { seat: "live-grid", ...grid },
      read: readSpawnResult,
    });
    expect(result.ok).toBe(false);
    expect(unwrap(await daemon.host.list()).seats.find((seat) => seat.seat === "live-grid")?.pid).toBe(
      original.pid,
    );
  }
});

test("a caller-bounded diagnostic file keeps only its byte prefix while every chunk still reaches the terminal", async () => {
  const chunks = ["é🙂\r\n", "中文\r\n", "done\r\n"];
  const bytes = new TextEncoder().encode(chunks.join(""));
  const recording = createRecording();
  const daemon = await cleanups.startDaemon({
    launcher: recordingLauncher(recording, { scriptFor: scriptOf(chunks) }),
  });
  // Every boundary includes positions inside UTF-8 code points and on either side of PTY chunks.
  for (const limit of Array.from({ length: bytes.byteLength + 2 }, (_, index) => index)) {
    const seat = `bounded-${limit}`;
    const path = `${daemon.home.dir}/${seat}.log`;
    unwrap(
      await daemon.host.call("spawn", {
        args: { seat, provider: "claude", outputLog: path, outputLogMaxBytes: limit, remainOnExit: true },
        read: readSpawnResult,
      }),
    );
    unwrap(await daemon.host.write({ seat, bytes: "first\n" }));
    unwrap(await daemon.host.write({ seat, bytes: "second\n" }));
    // Reopening the same diagnostic must count the bytes already there rather than granting another budget.
    unwrap(
      await daemon.host.call("logOutput", {
        args: { seat, path, maxBytes: limit },
        read: readLogOutputResult,
      }),
    );
    unwrap(await daemon.host.write({ seat, bytes: "third\n" }));
    const screen = unwrap(
      await daemon.host.call("readStyledScreen", {
        args: { seat },
        read: readStyledScreenResult,
      }),
    );
    expect(screen.text).toContain("done");
    expect(new Uint8Array(await Bun.file(path).arrayBuffer())).toEqual(bytes.slice(0, limit));
    unwrap(await daemon.host.kill(seat));
  }
});

// Production composition must connect the native output sink, not merely expose an unwired service port.
test("a spawned terminal appends its exact output to the selected file until logging stops", async () => {
  const recording = createRecording();
  const first = "é🙂 first\r\n";
  const second = "second\r\n";
  const daemon = await cleanups.startDaemon({
    launcher: recordingLauncher(recording, { scriptFor: scriptOf([first, second]) }),
  });
  const path = `${daemon.home.dir}/terminal-output.log`;
  unwrap(
    await daemon.host.call("spawn", {
      args: { seat: "logged", provider: "claude", outputLog: path, remainOnExit: true },
      read: readSpawnResult,
    }),
  );
  unwrap(await daemon.host.write({ seat: "logged", bytes: "first\n" }));
  const screen = unwrap(
    await daemon.host.call("readStyledScreen", {
      args: { seat: "logged" },
      read: readStyledScreenResult,
    }),
  );
  expect(screen.text).toContain("é🙂 first");
  expect(await Bun.file(path).text()).toBe(first);
  unwrap(
    await daemon.host.call("logOutput", {
      args: { seat: "logged", path: null },
      read: readLogOutputResult,
    }),
  );
  unwrap(await daemon.host.write({ seat: "logged", bytes: "second\n" }));
  expect(await Bun.file(path).text()).toBe(first);
});
