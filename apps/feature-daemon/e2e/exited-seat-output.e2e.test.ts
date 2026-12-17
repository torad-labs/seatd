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

/** Starts the seat and makes its program exit, answering once the daemon has told its exit. */
async function startAndExit(daemon: BootedDaemon, seat: string): Promise<void> {
  unwrap(await daemon.host.start({ seat, provider: "claude", workDir: daemon.home.rootDir }));
  unwrap(await daemon.host.subscribe(seat));
  unwrap(await daemon.host.write({ seat, bytes: "go\n" }));
  for await (const event of daemon.host.events()) {
    if (event.kind === "exit") {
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
  test("a program that prints two lines and exits 2 at once is read by capture and by the seatd capture command", async () => {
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
  });

  test("capture of an exited seat takes the newest rows a caller asks for, as it does while the seat runs", async () => {
    const rows = Array.from({ length: TALL_ROWS }, (_, index) => `row-${index}`).join("\r\n");
    const daemon = await daemonRunning(refusingProgram(`${rows}\r\n`, EXIT_REFUSED));
    await startAndExit(daemon, "tall");
    const everything = unwrap(
      await daemon.host.call("capture", { args: { seat: "tall" }, read: readCaptureResult }),
    );
    expect(everything.text).toContain("row-0\n");
    expect(everything.text).toContain("row-99\n");
    const newest = unwrap(
      await daemon.host.call("capture", {
        args: { seat: "tall", lines: NEWEST_ROWS },
        read: readCaptureResult,
      }),
    );
    // Each row ends in a newline, so the split leaves one empty piece after the last.
    expect(newest.text.split("\n").length).toBe(NEWEST_ROWS + 1);
    expect(newest.text).toContain("row-99\n");
    expect(newest.text).not.toContain("row-0\n");
    expect(newest.isTruncated).toBe(true);
  });

  test("a program that prints nothing leaves an empty capture, not an error", async () => {
    const daemon = await daemonRunning(refusingProgram(undefined, EXIT_REFUSED));
    await startAndExit(daemon, "silent");
    const text = await captured(daemon, "silent");
    expect(text.trim()).toBe("");
  });
});

describe("what a seat keeps, and for how long", () => {
  test("a seat that is still running answers capture as it did, and a killed seat is gone", async () => {
    const daemon = await daemonRunning(refusingProgram("ready\r\n", 0));
    unwrap(await daemon.host.start({ seat: "steady", provider: "claude", workDir: daemon.home.rootDir }));
    expect(await captured(daemon, "steady")).toContain("ready\n");
    unwrap(await daemon.host.kill("steady"));
    const refused = refusalOf(
      await daemon.host.call("capture", { args: { seat: "steady" }, read: readCaptureResult }),
    );
    expect(refused.error).toBe("UNKNOWN_SEAT");
  });

  test("a caller that undeclares the seat, or starts it again, no longer reads the old output", async () => {
    const outputs = ["first run\r\n", "second run\r\n"];
    let started = 0;
    const daemon = await daemonRunning(() => {
      const printed = outputs[started];
      started += 1;
      return { start: ENCODER.encode(printed ?? ""), turns: [{ output: NOTHING, exitCode: 0 }] };
    });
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
  test("a caller reads how a forgotten seat ended from fields beside the UNKNOWN_SEAT sentence", async () => {
    const daemon = await daemonRunning(refusingProgram("usage: probe NAME\r\n", EXIT_REFUSED));
    await startAndExit(daemon, "forgotten");
    unwrap(await daemon.host.undeclare("forgotten"));
    const asked = await daemon.host.status("forgotten");
    expect(asked.ok).toBe(false);
    expect(asked.ok === false && asked.error).toMatchObject({
      kind: "refused",
      error: "UNKNOWN_SEAT",
      reason: expect.stringContaining("exit 2"),
      ended: { exitCode: EXIT_REFUSED, end: "spawnFailed", endedAt: expect.any(Number) },
    });
    const cli = await seatdJson(daemon, ["status", "forgotten"]);
    expect(cli.printed).toMatchObject({
      ok: false,
      error: "UNKNOWN_SEAT",
      exitCode: EXIT_REFUSED,
      end: "spawnFailed",
    });
  });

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
