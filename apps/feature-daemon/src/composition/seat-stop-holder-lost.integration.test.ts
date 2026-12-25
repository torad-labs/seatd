import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import type { SeatdClient } from "@seatd/client/seatd-client";
import { testsOn } from "@seatd/host/_platform-tests";
import { createProcessSignals } from "@seatd/host/posix/process-signals.adapter";
import type { ExactProcess } from "@seatd/host/process-signals.port";
import { parseProcessStart } from "@seatd/host/process-start";
import { canStartRealScopes, realProgram, scratchFolders } from "#adapters/systemd/_seat-scopes-host.ts";
import { hostFacts } from "#adapters/transcripts/_process-scope-fixtures.ts";
import { DEFAULT_HOLDING_LIMITS } from "#features/seats/held-terminals.service.ts";
import { END_WAIT_MS, endHeard, gatedSystemd, POLL_MS, withDaemon } from "./_real-scopes-daemon.ts";

/*
 * A Stop of a seat whose terminal holder is lost, on this host's real user manager, with the holder the daemon starts
 * itself, run by no service manager, as an unmanaged daemon runs. The holder is lost by SIGKILL: its terminals close,
 * and nothing it held can report an exit again. The seat must end on what is proven, its scope's stop answered and its
 * leader gone, and not wait for an exit report that cannot come until a new holder answers, a reconnect window later.
 */

const TEST_TIMEOUT_MS = 60_000;
const SEAT = "held-1";
/** Well inside the holder's reconnect window, after which every seat of a lost holder ends whatever the Stop did. */
const ENDED_WITHIN_MS: number = DEFAULT_HOLDING_LIMITS.reconnectWindowMs / 2;

setDefaultTimeout(TEST_TIMEOUT_MS);

const scratch = scratchFolders();

const signals = createProcessSignals({ facts: hostFacts() });

/** Every seat leader's life a test started, and every file a gated `systemd-run` wrote its arguments to. */
const leadersStarted: ExactProcess[] = [];
const runArgvs: string[] = [];

/** The scope a gated `systemd-run` was asked to make, by the exact name it was given, where it was asked. */
async function unitNamedIn(runArgv: string): Promise<string | undefined> {
  const file = Bun.file(runArgv);
  if (!(await file.exists())) {
    return undefined;
  }
  const unit = (await file.text()).split("\n").find((argument) => argument.startsWith("--unit="));
  return unit?.slice("--unit=".length);
}

/**
 * Ends what the file's tests started, whether they passed, failed or ran out of time: each leader by its exact life,
 * so its program, which it became, ends with it, and each scope by its exact name, so nothing left in it runs on. The
 * cases run at once, so this runs once, after the last, and before the folders naming the scopes are removed.
 */
async function endWhatTestsStarted(): Promise<void> {
  for (const leader of leadersStarted.splice(0)) {
    signals.signal(leader, "SIGKILL");
  }
  const units = await Promise.all(runArgvs.splice(0).map(unitNamedIn));
  for (const unit of units) {
    if (unit !== undefined) {
      Bun.spawnSync([realProgram("systemctl"), "--user", "stop", "--", unit], {
        stdout: "ignore",
        stderr: "ignore",
      });
    }
  }
}

afterAll(async (): Promise<void> => {
  await endWhatTestsStarted();
  await scratch.removeAll();
});

/** The life `pid` names now: a leader's as its seat starts, or this test daemon's own holder's, never the machine's. */
function lifeNow(pid: number): ExactProcess {
  const life = signals.lifeOf(pid);
  if (life.kind !== "known") {
    throw new Error(`process ${pid} could not be read: ${life.kind}`);
  }
  return life.value;
}

/** Whether that life may still run: only a proof that it is gone counts as gone. */
function mayRun(target: ExactProcess): boolean {
  return signals.presenceOf(target) !== "gone";
}

/** Waits until `path` exists, or fails once `END_WAIT_MS` passed. */
async function untilMade(path: string, what: string): Promise<void> {
  const deadline = Date.now() + END_WAIT_MS;
  while (!(await Bun.file(path).exists())) {
    if (Date.now() > deadline) {
      throw new Error(`${what} never happened`);
    }
    await Bun.sleep(POLL_MS);
  }
}

/**
 * Starts the seat running a sleep that first writes its own life to `mark`, its pid and its start as `/proc/<pid>/stat`
 * gives it, and answers its leader's life.
 */
async function startSleeper(control: SeatdClient, mark: string): Promise<ExactProcess> {
  const started = await control.start({
    seat: SEAT,
    provider: "/bin/sh",
    workDir: "/tmp",
    extraArgs: [
      "-c",
      `echo "$$ $(cut -d ' ' -f 22 "/proc/$$/stat")" > "${mark}.part"; mv "${mark}.part" "${mark}"; exec sleep 900`,
    ],
  });
  if (!started.ok) {
    throw new Error(`${SEAT} did not start: ${JSON.stringify(started.error)}`);
  }
  const leader = lifeNow(started.value.pid);
  leadersStarted.push(leader);
  return leader;
}

/** The program's life, where it ran and wrote it: another process given its pid since is never taken for it. */
async function programAt(mark: string): Promise<ExactProcess | undefined> {
  const file = Bun.file(mark);
  if (!(await file.exists())) {
    return undefined;
  }
  const text = (await file.text()).trim();
  const [pid, startText = ""] = text.split(" ");
  const start = parseProcessStart(startText);
  if (start === undefined) {
    throw new Error(`the program wrote no life: ${text}`);
  }
  return { pid: Number(pid), start };
}

/** What a Stop came to: whether it was answered as a kill, whether the seat's end was heard in time, what still runs. */
interface Stopped {
  readonly isKilled: boolean;
  readonly isEndedInTime: boolean;
  readonly end: unknown;
  readonly running: readonly ("leader" | "program")[];
}

/** A Stop asked at `asked`: its answer, and the seat's end as its subscriber hears it. */
interface StopAsked {
  readonly asked: number;
  readonly killing: ReturnType<SeatdClient["kill"]>;
  readonly ending: Promise<unknown>;
}

/** The Stop's outcome once its answer and the seat's end have both come. */
async function stoppedOf(
  stop: StopAsked,
  seat: { readonly leader: ExactProcess; readonly mark: string },
): Promise<Stopped> {
  const [killed, end] = await Promise.all([stop.killing, stop.ending]);
  const isEndedInTime = Date.now() - stop.asked < ENDED_WITHIN_MS;
  const program = await programAt(seat.mark);
  const running: ("leader" | "program")[] = [];
  if (mayRun(seat.leader)) {
    running.push("leader");
  }
  if (program !== undefined && mayRun(program)) {
    running.push("program");
  }
  return { isKilled: killed.ok, isEndedInTime, end, running };
}

/** How long after the holder dies the launcher that outlived it opens its gate and goes on to enter its scope. */
const GATE_AFTER_HOLDER_MS = 1000;

/**
 * Opens the gate `GATE_AFTER_HOLDER_MS` after the holder died, and waits until nothing the seat started can run: the
 * launcher's life ended, and the program, where it ran, ended too. Answers what still runs after `END_WAIT_MS`.
 */
async function leftRunningPastGate(
  gate: string,
  seat: { readonly leader: ExactProcess; readonly mark: string },
): Promise<readonly string[]> {
  await Bun.sleep(GATE_AFTER_HOLDER_MS);
  await Bun.write(gate, "");
  const deadline = Date.now() + END_WAIT_MS;
  let running: string[] = [];
  do {
    const program = await programAt(seat.mark);
    running = [];
    if (mayRun(seat.leader)) {
      running.push("leader");
    }
    if (program !== undefined && mayRun(program)) {
      running.push("program");
    }
    await Bun.sleep(POLL_MS);
  } while (running.length > 0 && Date.now() < deadline);
  return running;
}

/**
 * A Stop of a seat whose launcher outlives its holder and has not entered its scope: asked in flight to the stalled
 * holder that is then killed, or once the holder was killed. What the Stop came to, what still ran past the gate's
 * opening, and whether the launcher could still run when the seat's end was heard.
 */
async function stopPastLostHolder(order: "inFlight" | "afterHolder"): Promise<Record<string, unknown>> {
  const gated = await gatedSystemd(await scratch.folderWith(), "lasting");
  runArgvs.push(gated.runArgv);
  const mark = `${gated.folder}/program-life`;
  const shape = { binaries: gated.folder, maxSeats: 2, isHeld: true };
  let seen: Record<string, unknown> = {};
  await withDaemon(shape, async (control, watcher, holder) => {
    const leader = await startSleeper(control, mark);
    const life = lifeNow(holder.holderPid());
    const { ended: ending } = await endHeard(watcher, SEAT);
    const wasLeaderRunning = isLeaderRunningAtEnd(ending, leader);
    if (order === "inFlight") {
      signals.signal(life, "SIGSTOP");
    } else {
      signals.signal(life, "SIGKILL");
    }
    const asked = Date.now();
    const killing = control.kill(SEAT);
    if (order === "inFlight") {
      await untilMade(gated.stopRan, "the seat's scope stop");
      signals.signal(life, "SIGKILL");
    }
    const left = await leftRunningPastGate(gated.gate, { leader, mark });
    const stopped = await stoppedOf({ asked, killing, ending }, { leader, mark });
    seen = { ...stopped, left, wasLeaderRunning: await wasLeaderRunning };
  });
  return seen;
}

/** Whether the seat's leader could still run when the seat's end was heard. */
function isLeaderRunningAtEnd(ending: Promise<unknown>, leader: ExactProcess): Promise<boolean> {
  return ending.then(() => mayRun(leader));
}

const ENDED_CLEAN: Stopped = {
  isKilled: true,
  isEndedInTime: true,
  end: { kind: "exit", seat: SEAT },
  running: [],
};

testsOn("linux", () => {
  describe.skipIf(!canStartRealScopes())("a Stop of a seat whose terminal holder is lost", () => {
    test("asked once the holder was killed, it ends the seat well inside the reconnect window, with none of its processes left", async () => {
      const folder = await scratch.folderWithRealPrograms("systemd-run", "systemctl");
      const mark = `${folder}/program-life`;
      await withDaemon({ binaries: folder, maxSeats: 2, isHeld: true }, async (control, watcher, holder) => {
        const leader = await startSleeper(control, mark);
        await untilMade(mark, "the seat's program running");
        const { ended: ending } = await endHeard(watcher, SEAT);
        signals.signal(lifeNow(holder.holderPid()), "SIGKILL");
        const asked = Date.now();
        const stopped = await stoppedOf({ asked, killing: control.kill(SEAT), ending }, { leader, mark });
        expect(stopped).toMatchObject(ENDED_CLEAN);
      });
    });

    test("in flight while its leader is still entering its scope and the stalled holder is then killed, it answers and ends the seat well inside the reconnect window", async () => {
      const gated = await gatedSystemd(await scratch.folderWith(), "byTest");
      runArgvs.push(gated.runArgv);
      const mark = `${gated.folder}/program-life`;
      const held = { binaries: gated.folder, maxSeats: 2, isHeld: true };
      await withDaemon(held, async (control, watcher, holder) => {
        const leader = await startSleeper(control, mark);
        const stalled = lifeNow(holder.holderPid());
        const { ended: ending } = await endHeard(watcher, SEAT);
        signals.signal(stalled, "SIGSTOP");
        const asked = Date.now();
        const killing = control.kill(SEAT);
        // The stop found no unit, and the kill went on to the leader's handle, in the holder that does not answer.
        await untilMade(gated.stopRan, "the seat's scope stop");
        signals.signal(stalled, "SIGKILL");
        const stopped = await stoppedOf({ asked, killing, ending }, { leader, mark });
        expect(stopped).toMatchObject(ENDED_CLEAN);
      });
      expect(await programAt(mark)).toBeUndefined();
    });
  });
});

testsOn("linux", () => {
  describe.skipIf(!canStartRealScopes())("a Stop of a seat whose launcher outlives its lost holder", () => {
    const endedWithItsLauncher = { ...ENDED_CLEAN, left: [], wasLeaderRunning: false };

    test("in flight to the stalled holder that is then killed, ends the launcher and then the seat, and no program runs without it", async () => {
      expect(await stopPastLostHolder("inFlight")).toMatchObject(endedWithItsLauncher);
    });

    test("asked once the holder was killed, ends the launcher and then the seat, and no program runs without it", async () => {
      expect(await stopPastLostHolder("afterHolder")).toMatchObject(endedWithItsLauncher);
    });
  });
});
