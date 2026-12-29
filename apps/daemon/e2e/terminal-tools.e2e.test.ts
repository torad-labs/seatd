import { afterEach, expect, test } from "@seatd/host/_seated-tests";
import type { JsonObject } from "@seatd/protocol/json-value.types";
import { readLogOutputResult } from "@seatd/protocol/verb-output-log";
import { readSpawnResult } from "@seatd/protocol/verb-results-spawn";
import { readStyledScreenResult, type StyledScreenResult } from "@seatd/protocol/verb-styled-screen";
import type { SimScript } from "#adapters/sim-backend/sim-backend.adapter.ts";
import type { ProcessSpec } from "#features/seats/seat-launcher.port.ts";
import { createCleanups } from "./_cleanups.ts";
import { type BootedDaemon, recordingLauncher, refusalOf, scriptOf, unwrap } from "./_harness.ts";
import { createRecording } from "./_recorded-process.ts";

const SGR_PARAMETERS = /^\[[0-9;]*m/u;
const cleanups = createCleanups();
afterEach(cleanups.runAll);

async function styledScreen(daemon: BootedDaemon, seat: string): Promise<StyledScreenResult> {
  return unwrap(await daemon.host.call("readStyledScreen", { args: { seat }, read: readStyledScreenResult }));
}

test("stopping a byte-exact log leaves styled Unicode capture and the plain frame hash in sync", async () => {
  const recording = createRecording();
  const first = "é🙂 first\r\n";
  const second = "second\r\n";
  const controlEscape = "\u001b";
  const words = ["é", "中", "🙂"];
  const chunks = words.map(
    (word: string): string => `${controlEscape}[2m${word}${controlEscape}[0m typed\r\n`,
  );
  const daemon = await cleanups.startDaemon({
    launcher: recordingLauncher(recording, { scriptFor: scriptOf([first, second, ...chunks]) }),
  });
  const path = `${daemon.home.dir}/terminal-output.log`;
  unwrap(
    await daemon.host.call("spawn", {
      args: { seat: "styled", provider: "claude", outputLog: path, remainOnExit: true },
      read: readSpawnResult,
    }),
  );
  unwrap(await daemon.host.write({ seat: "styled", bytes: "first\n" }));
  const logged = await styledScreen(daemon, "styled");
  expect(logged.text).toContain("é🙂 first");
  expect(await Bun.file(path).text()).toBe(first);
  unwrap(
    await daemon.host.call("logOutput", {
      args: { seat: "styled", path: null },
      read: readLogOutputResult,
    }),
  );
  unwrap(await daemon.host.write({ seat: "styled", bytes: "second\n" }));
  expect(await Bun.file(path).text()).toBe(first);
  for (const word of words) {
    unwrap(await daemon.host.write({ seat: "styled", bytes: "next\n" }));
    const styled = await styledScreen(daemon, "styled");
    const plain = unwrap(await daemon.host.readScreen("styled"));
    if (!("frame" in plain)) {
      throw new Error("An unconditional screen read omitted the frame.");
    }
    expect(styled.hash).toBe(plain.hash);
    expect(styled.text).toContain("second");
    expect(styled.text).toContain(word);
    const plainText = styled.text
      .split(controlEscape)
      .map((part: string): string => part.replace(SGR_PARAMETERS, ""))
      .join("");
    expect(plainText).toBe(plain.frame);
    expect(plainText).toContain(`${word} typed`);
    expect(styled.text).not.toBe(plain.frame);
  }
  expect(await Bun.file(path).text()).toBe(first);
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

test("invalid grids leave the original process and grid intact through the next valid respawn", async () => {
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
    const launched = unwrap(await daemon.host.call(verb, { args, read: readSpawnResult }));
    unwrap(await daemon.host.write({ seat: "initial-grid", bytes: "show initial geometry\n" }));
    const screen = unwrap(await daemon.host.readScreen("initial-grid"));
    if (!("frame" in screen)) {
      throw new Error("An unconditional initial screen read omitted its frame.");
    }
    expect(screen.frame).toContain("size:200x50");
    expect(screen.frame).toContain(longLine);
    expect(screen.frame).toContain("row-0");
    expect(screen.frame).toContain("row-39");
    if (verb === "spawn") {
      await assertGridUnchanged(daemon, launched.pid);
    }
  }
});

async function assertGridUnchanged(daemon: BootedDaemon, originalPid: number): Promise<void> {
  for (const grid of INVALID_GRIDS) {
    const spawned = await daemon.host.call("spawn", {
      args: { seat: "invalid-grid", provider: "claude", ...grid },
      read: readSpawnResult,
    });
    const respawned = await daemon.host.call("respawn", {
      args: { seat: "initial-grid", ...grid },
      read: readSpawnResult,
    });
    const context = JSON.stringify(grid);
    expect(refusalOf(spawned).error, context).toBe("MALFORMED");
    expect(refusalOf(respawned), context).toEqual(refusalOf(spawned));
    expect(unwrap(await daemon.host.list()).seats, context).toEqual([
      expect.objectContaining({ seat: "initial-grid", pid: originalPid, hasExited: false }),
    ]);
  }
}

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
    const screen = await styledScreen(daemon, seat);
    expect(screen.text).toContain("done");
    expect(new Uint8Array(await Bun.file(path).arrayBuffer())).toEqual(bytes.slice(0, limit));
    unwrap(await daemon.host.kill(seat));
  }
});
