import { afterEach, describe, expect, test } from "@seatd/host/_seated-tests";
import { readCaptureResult } from "@seatd/protocol/verb-capture";
import { createBunTerminalAdapter } from "#adapters/bun-terminal/seat-launcher.adapter.ts";
import type { SimScript } from "#adapters/sim-backend/sim-backend.adapter.ts";
import type { ProcessSpec } from "#features/seats/seat-launcher.port.ts";
import { runSeatd } from "../../cli/src/cli/seatd-run.service.ts";
import { createCleanups } from "./_cleanups.ts";
import { type BootedDaemon, createRecording, recordingLauncher, refusalOf, unwrap } from "./_harness.ts";

/*
 * What a caller that starts a program as a seat can read after the program has exited: a program that refuses at once
 * still leaves what it printed, for as long as the daemon still holds the seat's row.
 */

const ENCODER = new TextEncoder();
const NOTHING = new Uint8Array(0);
const EXIT_REFUSED = 2;
const TALL_ROWS = 100;
const NEWEST_ROWS = 30;
/** The daemon keeps this many natural exits (`MAX_EXITED_TOMBSTONES`); one more pushes the oldest out. */
const KEPT_EXITS = 64;

const cleanups = createCleanups();
afterEach(cleanups.runAll);

/** A program that draws `printed` as it starts and exits with `code` at the first write it is sent. */
function refusingProgram(printed: string | undefined, code: number): (spec: ProcessSpec) => SimScript {
  return () => {
    const turns = [{ output: NOTHING, exitCode: code }];
    if (printed === undefined) {
      return { turns };
    }
    return { start: ENCODER.encode(printed), turns };
  };
}

async function daemonRunning(scriptFor: (spec: ProcessSpec) => SimScript): Promise<BootedDaemon> {
  return await cleanups.startDaemon({ launcher: recordingLauncher(createRecording(), { scriptFor }) });
}

async function startAndExit(daemon: BootedDaemon, seat: string): Promise<void> {
  unwrap(await daemon.host.start({ seat, provider: "claude", workDir: daemon.home.rootDir }));
  await exitOnWrite(daemon, seat);
}

/** The next write ends the program. Wait for the daemon to report its exit. */
async function exitOnWrite(daemon: BootedDaemon, seat: string): Promise<void> {
  unwrap(await daemon.host.subscribe(seat));
  unwrap(await daemon.host.write({ seat, bytes: "go\n" }));
  for await (const event of daemon.host.events()) {
    if (event.kind === "exit" && event.seat === seat) {
      return;
    }
  }
  throw new Error(`seat ${seat} never reported an exit`);
}

async function captured(daemon: BootedDaemon, seat: string): Promise<string> {
  const reply = unwrap(await daemon.host.call("capture", { args: { seat }, read: readCaptureResult }));
  return reply.text;
}

/** Runs `seatd --json <command>` against the daemon and returns its exit code and the one JSON line it printed. */
async function seatdJson(
  daemon: BootedDaemon,
  command: readonly string[],
): Promise<{ readonly code: number; readonly printed: unknown }> {
  const out: string[] = [];
  const code = await runSeatd({
    argv: ["--json", ...command],
    environment: {
      env: Object.fromEntries([
        ["SEATD_ROOT", daemon.home.rootDir],
        ["HOME", daemon.home.rootDir],
      ]),
      cwd: daemon.home.rootDir,
      isStdinTty: false,
      output: {
        out: (line: string): void => {
          out.push(line);
        },
        err: (line: string): void => {
          throw new Error(line);
        },
      },
      readStdin: async () => "",
    },
  });
  return { code, printed: JSON.parse(out.join("")) };
}

describe("what a seat's program printed, after it exits", () => {
  test("capture preserves a fast failure’s output until undeclare; status still describes the exit afterward", async () => {
    const daemon = await daemonRunning(
      refusingProgram("usage: probe <name>\r\nno such name\r\n", EXIT_REFUSED),
    );
    await startAndExit(daemon, "probe");
    const status = unwrap(await daemon.host.status("probe"));
    expect(status.process).toMatchObject({ hasExited: true, exitCode: EXIT_REFUSED });
    const text = await captured(daemon, "probe");
    expect(text).toContain("usage: probe <name>\nno such name\n");
    const cli = await seatdJson(daemon, ["capture", "probe"]);
    expect(cli.code).toBe(0);
    expect(cli.printed).toMatchObject({
      ok: true,
      command: "capture",
      result: { text: expect.stringContaining("usage: probe <name>\nno such name\n"), isTruncated: false },
    });

    unwrap(await daemon.host.undeclare("probe"));
    const asked = await daemon.host.status("probe");
    expect(asked.ok).toBe(false);
    expect(asked.ok === false && asked.error).toMatchObject({
      kind: "refused",
      error: "UNKNOWN_SEAT",
      reason: expect.stringContaining("exit 2"),
      ended: { exitCode: EXIT_REFUSED, end: "spawnFailed", endedAt: expect.any(Number) },
    });
    const forgotten = await seatdJson(daemon, ["status", "probe"]);
    expect(forgotten.printed).toMatchObject({
      ok: false,
      error: "UNKNOWN_SEAT",
      exitCode: EXIT_REFUSED,
      end: "spawnFailed",
    });
  });
});

test("live and exited captures retain scrollback, and both CLI and wire can select its newest rows", async () => {
  const rows = Array.from({ length: TALL_ROWS }, (_, index) => `row-${index}`);
  const daemon = await daemonRunning(() => ({
    turns: [
      { output: ENCODER.encode(rows.join("\r\n")), exitCode: undefined },
      { output: ENCODER.encode("\r\n"), exitCode: EXIT_REFUSED },
    ],
  }));
  const seat = "tall";
  unwrap(await daemon.host.start({ seat, provider: "claude", workDir: daemon.home.rootDir }));
  unwrap(await daemon.host.write({ seat, bytes: "produce" }));
  const live = await captured(daemon, seat);
  expect(live).toContain(`${rows.join("\n")}\n`);
  const frame = unwrap(await daemon.host.readScreen(seat));
  expect(frame).toMatchObject({ frame: expect.not.stringContaining("row-0\n") });

  const lines = 8;
  const cli = await seatdJson(daemon, ["capture", seat, "--lines", String(lines)]);
  expect(cli.code).toBe(0);
  expect(cli.printed).toMatchObject({
    ok: true,
    command: "capture",
    result: { text: `${rows.slice(-lines).join("\n")}\n`, isTruncated: true },
  });

  await exitOnWrite(daemon, seat);
  const everything = await captured(daemon, seat);
  expect(everything).toContain(`${rows.join("\n")}\n`);
  const newest = unwrap(
    await daemon.host.call("capture", {
      args: { seat, lines: NEWEST_ROWS },
      read: readCaptureResult,
    }),
  );
  // The final CRLF moved the cursor onto a blank row, which counts toward the line limit.
  expect(newest.text).toBe(`${rows.slice(1 - NEWEST_ROWS).join("\n")}\n\n`);
  expect(newest.isTruncated).toBe(true);
});

describe("what a seat keeps, and for how long", () => {
  test("a silent failure leaves an empty capture; new runs replace it and undeclare drops it", async () => {
    const outputs = [undefined, "first run\r\n", "second run\r\n"];
    const daemon = await daemonRunning((spec: ProcessSpec) => {
      const output = outputs.shift();
      if (output === undefined) {
        return refusingProgram(undefined, EXIT_REFUSED)(spec);
      }
      return refusingProgram(output, 0)(spec);
    });
    await startAndExit(daemon, "again");
    expect((await captured(daemon, "again")).trim()).toBe("");
    await startAndExit(daemon, "again");
    expect(await captured(daemon, "again")).toContain("first run\n");
    await startAndExit(daemon, "again");
    const second = await captured(daemon, "again");
    expect(second).toContain("second run\n");
    expect(second).not.toContain("first run");
    unwrap(await daemon.host.undeclare("again"));
    const gone = refusalOf(
      await daemon.host.call("capture", { args: { seat: "again" }, read: readCaptureResult }),
    );
    expect(gone.error).toBe("UNKNOWN_SEAT");
  });
});

describe("a seat the daemon has forgotten", () => {
  test("the daemon keeps the output of the newest exits only, so held memory stays bounded", async () => {
    const daemon = await daemonRunning(refusingProgram("kept\r\n", 0));
    const seats = Array.from({ length: KEPT_EXITS + 1 }, (_, index) => `exit-${index}`);
    for (const seat of seats) {
      await startAndExit(daemon, seat);
    }
    const oldest = refusalOf(
      await daemon.host.call("capture", { args: { seat: "exit-0" }, read: readCaptureResult }),
    );
    expect(oldest.error).toBe("UNKNOWN_SEAT");
    expect(await captured(daemon, "exit-1")).toContain("kept\n");
    expect(await captured(daemon, `exit-${KEPT_EXITS}`)).toContain("kept\n");
  });
});

describe("what a real program printed, after it exits", () => {
  test("a shell that prints to both streams and exits 2 leaves both lines", async () => {
    const daemon = await cleanups.startDaemon({ launcher: createBunTerminalAdapter });
    unwrap(
      await daemon.host.start({
        seat: "refuses",
        provider: "/bin/sh",
        workDir: daemon.home.rootDir,
        extraArgs: ["-c", "echo usage: refuses NAME; echo no such name >&2; exit 2"],
      }),
    );
    // A detailed subscribe is answered with the exit whether the program has already ended or ends later.
    unwrap(await daemon.host.subscribe("refuses", { isExitDetailed: true }));
    for await (const event of daemon.host.events()) {
      if (event.kind === "exit") {
        break;
      }
    }
    const text = await captured(daemon, "refuses");
    expect(text).toContain("usage: refuses NAME\nno such name\n");
    expect(unwrap(await daemon.host.status("refuses")).process).toMatchObject({
      hasExited: true,
      exitCode: EXIT_REFUSED,
    });
  });
});
