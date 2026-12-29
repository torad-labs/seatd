import { expect, test } from "@seatd/host/_seated-tests";
import { SEATD_VARIABLE } from "@seatd/protocol/seatd-variables";
import { EXIT_UNKNOWN_SEAT, jsonOf, PIPE_ENTRY, seatdAt } from "./_cli.ts";
import { unwrap } from "./_harness.ts";
import {
  bootPlainDaemon,
  type PlainDaemon,
  type PlainPlace,
  plainPlace,
  removePlace,
} from "./_plain-daemon.ts";

/*
 * Real daemon crash (`SIGKILL`) with real `seatd-pipe` seats attached:
 * 1. A surviving pipe seat comes back immediately when the next daemon boots (before the launcher's 1 s reconnect
 *    timer), keeps its single recovered episode and any live rename across the launcher's reconnect, and stops cleanly
 *    via `seatd stop`.
 * 2. Calling `seatd stop` immediately after the next daemon boots ends the surviving pipe seat and prevents its
 *    launcher from re-registering it afterwards.
 * 3. When the pipe seat's process really ended while no daemon ran, it does not come back, and `seatd stop` succeeds
 *    with `killed: false, processGone: true` (as `kill` answers `killed: false`) and says so in its message.
 */

const POLL_MS = 50;
const WAIT_MS = 15_000;
const RECONNECT_SETTLE_MS = 1500;
const TEST_TIMEOUT_MS = 60_000;
const HOST_SESSION_ID = "local_726d5a53-b712-4382-aace-f30a86cad0a8";
const FOREIGN =
  /^(?:SEATD_|TORAD_|NOTIFY_SOCKET$|WATCHDOG_|INVOCATION_ID$|XPC_SERVICE_NAME$|CODEX_HOME$|CLAUDE_CONFIG_DIR$)/u;
const DAEMON_SETTINGS: Readonly<Record<string, string>> = {
  [SEATD_VARIABLE.allowUncapped.current]: "1",
};

interface AttachedPipe {
  readonly proc: ReturnType<typeof Bun.spawn>;
  readonly stderrPath: string;
  stopHard(): Promise<void>;
}

function pipeEnvironment(place: PlainPlace): Record<string, string> {
  return Object.fromEntries([
    ...Object.entries(Bun.env).filter(
      (pair): pair is [string, string] => pair[1] !== undefined && !FOREIGN.test(pair[0]),
    ),
    ["HOME", place.home],
    ["SEATD_ROOT", place.root],
    ["CLAUDE_CODE_HOST_SESSION_ID", HOST_SESSION_ID],
  ]);
}

function startRealPipe(place: PlainPlace, seat: string): AttachedPipe {
  const stderrPath = `${place.dir}/pipe-${seat}.err`;
  const proc = Bun.spawn(
    [process.execPath, PIPE_ENTRY, "--name", seat, "--root", place.root, "--", "/bin/cat"],
    {
      cwd: place.home,
      env: pipeEnvironment(place),
      stdin: "pipe",
      stdout: "pipe",
      stderr: Bun.file(stderrPath),
    },
  );
  return {
    proc,
    stderrPath,
    stopHard: async (): Promise<void> => {
      if (proc.exitCode === null && proc.signalCode === null) {
        proc.kill("SIGKILL");
      }
      await proc.exited;
    },
  };
}

function killPositivePid(pid: number): void {
  if (pid <= 1) {
    return;
  }
  try {
    process.kill(pid, "SIGKILL");
  } catch (killError: unknown) {
    if (!(killError instanceof Error && "code" in killError && killError.code === "ESRCH")) {
      throw killError;
    }
  }
}

async function waitForLiveSeat(
  daemon: PlainDaemon,
  seat: string,
): Promise<{ readonly pid: number; readonly id: string; readonly workDir: string }> {
  const deadline = Date.now() + WAIT_MS;
  while (Date.now() < deadline) {
    const listed = unwrap(await daemon.host.list());
    const found = listed.seats.find((row) => row.seat === seat && !row.hasExited);
    if (found?.pid !== undefined && found.pid > 0 && found.id !== undefined && found.workDir !== undefined) {
      return { pid: found.pid, id: found.id, workDir: found.workDir };
    }
    await Bun.sleep(POLL_MS);
  }
  throw new Error(`seat ${seat} did not appear live within ${WAIT_MS} ms`);
}

async function waitForPipeStderr(stderrPath: string, text: string): Promise<void> {
  const deadline = Date.now() + WAIT_MS;
  while (Date.now() < deadline) {
    const current = await Bun.file(stderrPath).text();
    if (current.includes(text)) {
      return;
    }
    await Bun.sleep(POLL_MS);
  }
  throw new Error(`pipe stderr at ${stderrPath} never contained ${JSON.stringify(text)}`);
}

test(
  "a surviving pipe seat comes back immediately after a daemon SIGKILL and stays one continuous seat across reconnect",
  async () => {
    const place = await plainPlace("private");
    let daemon: PlainDaemon | undefined;
    let pipe: AttachedPipe | undefined;
    try {
      daemon = await bootPlainDaemon(place, DAEMON_SETTINGS);
      pipe = startRealPipe(place, "survivor");
      const before = await waitForLiveSeat(daemon, "survivor");

      await daemon.kill();
      daemon = await bootPlainDaemon(place, DAEMON_SETTINGS);

      const immediateList = jsonOf(await seatdAt(place.root, ["--json", "list"]));
      expect(immediateList).toMatchObject({
        ok: true,
        command: "list",
        result: {
          seats: [
            {
              seat: "survivor",
              pid: before.pid,
              exited: false,
              io: "pipe",
              workDir: before.workDir,
              hostSession: HOST_SESSION_ID,
            },
          ],
        },
      });
      const immediateRow = unwrap(await daemon.host.list()).seats.find((row) => row.seat === "survivor");
      expect(immediateRow?.id).toBeDefined();
      expect(immediateRow?.id).not.toBe(before.id);
      const immediateStatus = unwrap(await daemon.host.status("survivor"));
      expect(immediateStatus.process).toMatchObject({ pid: before.pid, hasExited: false });

      await waitForPipeStderr(pipe.stderrPath, "seat survivor registered again with seatd");
      const afterReconnect = unwrap(await daemon.host.list()).seats.find((row) => row.seat === "survivor");
      expect(afterReconnect?.id).toBe(immediateRow?.id);
      expect(afterReconnect?.pid).toBe(before.pid);

      const stopped = jsonOf(await seatdAt(place.root, ["--json", "stop", "survivor"]));
      expect(stopped).toEqual({ ok: true, command: "stop", result: { killed: true } });
      await pipe.proc.exited;
    } finally {
      await pipe?.stopHard();
      await daemon?.close();
      await removePlace(place);
    }
  },
  TEST_TIMEOUT_MS,
);

test(
  "stopping a surviving pipe seat immediately after daemon SIGKILL ends it and blocks re-adoption; a dead one reports processGone",
  async () => {
    const place = await plainPlace("private");
    let daemon: PlainDaemon | undefined;
    let livePipe: AttachedPipe | undefined;
    let deadPipe: AttachedPipe | undefined;
    try {
      daemon = await bootPlainDaemon(place, DAEMON_SETTINGS);
      livePipe = startRealPipe(place, "stop-early");
      deadPipe = startRealPipe(place, "gone-while-down");
      await waitForLiveSeat(daemon, "stop-early");
      const deadBefore = await waitForLiveSeat(daemon, "gone-while-down");
      unwrap(await daemon.host.seatRename("gone-while-down", "gone-renamed"));

      await daemon.kill();
      await deadPipe.stopHard();
      killPositivePid(deadBefore.pid);

      daemon = await bootPlainDaemon(place, DAEMON_SETTINGS);

      const stoppedLive = await seatdAt(place.root, ["--json", "stop", "stop-early"]);
      expect(stoppedLive.exitCode).toBe(0);
      expect(jsonOf(stoppedLive)).toEqual({ ok: true, command: "stop", result: { killed: true } });
      await livePipe.proc.exited;
      await Bun.sleep(RECONNECT_SETTLE_MS);
      expect(unwrap(await daemon.host.list()).seats).toEqual([]);

      expect(unwrap(await daemon.host.kill("gone-renamed"))).toEqual({ isKilled: false });
      const stoppedDeadText = await seatdAt(place.root, ["stop", "gone-renamed"]);
      expect(stoppedDeadText.exitCode).toBe(0);
      expect(stoppedDeadText.stdout).toContain(
        "gone-renamed is not running (its process ended while seatd was down)",
      );
      const stoppedDeadJson = await seatdAt(place.root, ["--json", "stop", "gone-renamed"]);
      expect(stoppedDeadJson.exitCode).toBe(0);
      expect(jsonOf(stoppedDeadJson)).toEqual({
        ok: true,
        command: "stop",
        result: { killed: false, processGone: true },
      });

      const unknownStop = await seatdAt(place.root, ["--json", "stop", "never-existed"]);
      expect(unknownStop.exitCode).toBe(EXIT_UNKNOWN_SEAT);
      expect(jsonOf(unknownStop)).toMatchObject({ ok: false, command: "stop", error: "UNKNOWN_SEAT" });
    } finally {
      await livePipe?.stopHard();
      await deadPipe?.stopHard();
      await daemon?.close();
      await removePlace(place);
    }
  },
  TEST_TIMEOUT_MS,
);
