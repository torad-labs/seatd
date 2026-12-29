import { afterEach, expect, test } from "@seatd/host/_seated-tests";
import { readCaptureResult } from "@seatd/protocol/verb-capture";
import { type PipeReportEvent, pipeReportArgumentsOf } from "@seatd/protocol/verb-pipe-seat";
import { readPipeReportResult, readPipeSpawnResult } from "@seatd/protocol/verb-pipe-seat-results";
import type { SimScript } from "#adapters/sim-backend/sim-backend.adapter.ts";
import type { ProcessSpec } from "#features/seats/seat-launcher.port.ts";
import { createCleanups } from "./_cleanups.ts";
import { seatdJson } from "./_cli-in-process.ts";
import { startAndExit } from "./_exited-seats.ts";
import { type BootedDaemon, recordingLauncher, refusalOf, unwrap } from "./_harness.ts";
import { createRecording } from "./_recorded-process.ts";

/*
 * `seatd wait --until dead` against a real daemon when the seat exited before `wait` ran: terminal tombstones return
 * their status summary, reaped seats (pipe, killed) return `status: null` with recorded `ended` fields, and unknown
 * seats or `--until idle` still exit 3 with `UNKNOWN_SEAT`.
 */

const ENCODER = new TextEncoder();
const NOTHING = new Uint8Array(0);
const EXIT_REFUSED = 2;
const EXIT_PIPE_FAILED = 7;
const EXIT_UNKNOWN_SEAT = 3;

const cleanups = createCleanups();
afterEach(cleanups.runAll);

function exitingProgram(code: number): (spec: ProcessSpec) => SimScript {
  return () => ({ start: ENCODER.encode("done\r\n"), turns: [{ output: NOTHING, exitCode: code }] });
}

async function daemonRunning(code: number): Promise<BootedDaemon> {
  return await cleanups.startDaemon({
    launcher: recordingLauncher(createRecording(), { scriptFor: exitingProgram(code) }),
  });
}

async function startAndExitPipeSeat(
  daemon: BootedDaemon,
  seat: string,
  exit: Extract<PipeReportEvent, { readonly kind: "exited" }>,
): Promise<void> {
  const { token } = unwrap(
    await daemon.host.call("pipeSpawn", {
      args: { seat, provider: "/bin/cat", workDir: daemon.home.rootDir, extraArgs: [] },
      read: readPipeSpawnResult,
    }),
  );
  unwrap(
    await daemon.host.call("pipeReport", {
      args: pipeReportArgumentsOf({ seat, token, event: { kind: "started", pid: process.pid } }),
      read: readPipeReportResult,
    }),
  );
  unwrap(
    await daemon.host.call("pipeReport", {
      args: pipeReportArgumentsOf({ seat, token, event: exit }),
      read: readPipeReportResult,
    }),
  );
}

test("waiting after exit distinguishes a terminal tombstone, a reaped kill, and a seat never started", async () => {
  const daemon = await daemonRunning(EXIT_REFUSED);
  await startAndExit(daemon, "short-term");
  const cli = await seatdJson(daemon, ["wait", "short-term", "--until", "dead"]);
  expect(cli.code).toBe(0);
  expect(cli.printed).toMatchObject({
    ok: true,
    command: "wait",
    result: {
      seat: "short-term",
      matched: "dead",
      status: { seat: "short-term", process: { hasExited: true, exitCode: EXIT_REFUSED, signal: null } },
    },
  });

  unwrap(await daemon.host.start({ seat: "killed-one", provider: "claude", workDir: daemon.home.rootDir }));
  const capture = { args: { seat: "killed-one" }, read: readCaptureResult };
  expect(unwrap(await daemon.host.call("capture", capture)).text).toContain("done\n");
  unwrap(await daemon.host.kill("killed-one"));
  expect(refusalOf(await daemon.host.call("capture", capture)).error).toBe("UNKNOWN_SEAT");
  const killed = await seatdJson(daemon, ["wait", "killed-one", "--until", "dead"]);
  expect(killed.code).toBe(0);
  expect(killed.printed).toMatchObject({
    ok: true,
    command: "wait",
    result: {
      seat: "killed-one",
      matched: "dead",
      status: null,
      end: "killed",
      endedAt: expect.any(Number),
    },
  });
  const missing = await seatdJson(daemon, ["wait", "never-ran", "--until", "dead"]);
  expect(missing.code).toBe(EXIT_UNKNOWN_SEAT);
  expect(missing.printed).toMatchObject({ ok: false, error: "UNKNOWN_SEAT" });
  const wantIdle = await seatdJson(daemon, ["wait", "killed-one", "--until", "idle"]);
  expect(wantIdle.code).toBe(EXIT_UNKNOWN_SEAT);
  expect(wantIdle.printed).toMatchObject({ ok: false, error: "UNKNOWN_SEAT" });
});

test("short-lived pipe seats return matched dead with status null and recorded exitCode or signal", async () => {
  const daemon = await daemonRunning(0);
  await startAndExitPipeSeat(daemon, "pipe-code", {
    kind: "exited",
    code: EXIT_PIPE_FAILED,
    signal: undefined,
  });
  const byCode = await seatdJson(daemon, ["wait", "pipe-code", "--until", "dead"]);
  expect(byCode.code).toBe(0);
  expect(byCode.printed).toMatchObject({
    ok: true,
    command: "wait",
    result: {
      seat: "pipe-code",
      matched: "dead",
      status: null,
      exitCode: EXIT_PIPE_FAILED,
      endedAt: expect.any(Number),
    },
  });
  await startAndExitPipeSeat(daemon, "pipe-sig", { kind: "exited", code: undefined, signal: "SIGTERM" });
  const bySignal = await seatdJson(daemon, ["wait", "pipe-sig", "--until", "dead"]);
  expect(bySignal.code).toBe(0);
  expect(bySignal.printed).toMatchObject({
    ok: true,
    command: "wait",
    result: {
      seat: "pipe-sig",
      matched: "dead",
      status: null,
      signal: "SIGTERM",
      endedAt: expect.any(Number),
    },
  });
});
