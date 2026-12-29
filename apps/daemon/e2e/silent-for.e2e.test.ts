import { afterEach, expect, test } from "@seatd/host/_seated-tests";
import { isJsonObjectValue } from "@seatd/protocol/field-readers";
import type { JsonObject, JsonValue } from "@seatd/protocol/json-value.types";
import { createBunTerminalAdapter } from "#adapters/bun-terminal/seat-launcher.adapter.ts";
import { createCleanups } from "./_cleanups.ts";
import { EXIT_BAD_INVOCATION } from "./_cli.ts";
import { type CliRun, startCli } from "./_cli-in-process.ts";
import { type BootedDaemon, drive, unwrap } from "./_harness.ts";

/*
 * `--silent-for` against a real daemon and a real terminal (#344): a seat whose leader is alive and printing nothing,
 * as one hung inside a foreground subprocess is, is reported silent by `wait --until ...,silent` and `subscribe`,
 * and `subscribe` says when it prints again. The test daemon keeps time on a manual clock, which each test drives
 * while it waits for the CLI, so a second of silence passes as soon as the seat has printed its one line.
 */

/** How often a test looks again for a line it waits for. */
const POLL_MS = 50;
/** `--silent-for 1s`, in milliseconds. */
const SILENT_FOR_MS = 1000;
/** A real daemon starts, a seat goes quiet for a second, and the CLI reads its evidence: well inside this. */
const TEST_MS = 30_000;

const cleanups = createCleanups();
afterEach(cleanups.runAll);

/** What the hung seat prints once, before it goes quiet. */
const FIRST_LINE = "building";

/**
 * A leader that prints once and then hangs in a child that prints nothing, as a stuck test run does. It returns once
 * the line is on the seat's screen, so the silence the test measures starts after it.
 */
async function hungSeat(daemon: BootedDaemon, seat: string): Promise<void> {
  unwrap(
    await daemon.host.start({
      seat,
      provider: "/bin/sh",
      workDir: daemon.home.rootDir,
      extraArgs: ["-c", `echo ${FIRST_LINE}; exec cat > /dev/null`],
    }),
  );
  for (;;) {
    const screen = unwrap(await daemon.host.readScreen(seat));
    if ("frame" in screen && screen.frame.includes(FIRST_LINE)) {
      return;
    }
    await Bun.sleep(POLL_MS);
  }
}

async function lineWith(run: CliRun, event: string): Promise<JsonObject> {
  for (;;) {
    if (run.errors.length > 0) {
      throw new Error(`seatd wrote to standard error: ${run.errors.join("\n")}`);
    }
    for (const line of run.lines) {
      const parsed: JsonValue = JSON.parse(line);
      if (isJsonObjectValue(parsed) && parsed.event === event) {
        return parsed;
      }
      if (isJsonObjectValue(parsed) && parsed.ok === false) {
        throw new Error(`seatd refused: ${line}`);
      }
    }
    await Bun.sleep(POLL_MS);
  }
}

test(
  "wait --until silent requires a duration and matches a live seat only after that much silence",
  async () => {
    const daemon = await cleanups.startDaemon({ launcher: createBunTerminalAdapter });
    const missing = startCli(daemon, ["--json", "wait", "anything", "--until", "silent"]);
    expect(await missing.code).toBe(EXIT_BAD_INVOCATION);
    expect(missing.errors.join("\n")).toContain("--until silent needs --silent-for <duration>");

    await hungSeat(daemon, "hung");
    const run = startCli(daemon, [
      "--json",
      "wait",
      "hung",
      "--until",
      "dead,silent",
      "--silent-for",
      "1s",
      "--timeout",
      "60s",
    ]);
    const code = await drive(daemon.root, run.code);
    expect({ code, errors: run.errors, lines: run.lines }).toMatchObject({ code: 0, errors: [] });
    const wire = JSON.parse(run.lines.join(""));
    // Read before toMatchObject, which leaves its matchers in the object it was given.
    const { silentForMs } = wire.result.silence;
    expect(wire).toMatchObject({
      ok: true,
      command: "wait",
      result: {
        seat: "hung",
        matched: "silent",
        silence: { silentForMs: expect.any(Number), lastOutputAt: expect.any(Number) },
        status: { seat: "hung", process: { hasExited: false } },
      },
    });
    expect(silentForMs).toBeGreaterThanOrEqual(SILENT_FOR_MS);
  },
  TEST_MS,
);

test(
  "subscribe --silent-for prints silent with the seat's evidence, then resumed when it prints again",
  async () => {
    const daemon = await cleanups.startDaemon({ launcher: createBunTerminalAdapter });
    await hungSeat(daemon, "quiet");
    const run = startCli(daemon, [
      "--json",
      "subscribe",
      "quiet",
      "--silent-for",
      "1s",
      "--until-stdin-closes",
    ]);
    const silent = await drive(daemon.root, lineWith(run, "silent"));
    expect(silent).toMatchObject({ event: "silent", seat: "quiet", lastOutputAt: expect.any(Number) });
    expect(silent.silentForMs).toBeGreaterThanOrEqual(SILENT_FOR_MS);
    expect(silent).toHaveProperty("processCount");
    expect(silent).toHaveProperty("cpuDeltaTicks");
    // The terminal echoes what is typed into it, which is output: the seat is no longer silent.
    unwrap(await daemon.host.write({ seat: "quiet", bytes: "x\n" }));
    const resumed = await drive(daemon.root, lineWith(run, "resumed"));
    expect(resumed).toMatchObject({ event: "resumed", seat: "quiet", lastOutputAt: expect.any(Number) });
    run.closeStdin();
    expect(await drive(daemon.root, run.code)).toBe(0);
  },
  TEST_MS,
);
