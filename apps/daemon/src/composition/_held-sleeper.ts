import type { SeatdClient } from "@seatd/client/seatd-client";
import { createProcessSignals } from "@seatd/host/posix/process-signals.adapter";
import type { ExactProcess } from "@seatd/host/process-signals.port";
import { parseProcessStart } from "@seatd/host/process-start";
import { realProgram } from "#adapters/systemd/_seat-scopes-host.ts";
import { hostFacts } from "#adapters/transcripts/_process-scope-fixtures.ts";
import { DEFAULT_HOLDING_LIMITS } from "#features/seats/held-terminals.service.ts";
import { END_WAIT_MS, POLL_MS } from "./_real-scopes-daemon.ts";

/*
 * A seat running a sleep, on this host's real user manager, for the tests of its Stop before its wrapper asked for its
 * scope (`seat-stop-entering.integration.test.ts`), and once its terminal holder is lost
 * (`seat-stop-holder-lost.integration.test.ts`) or silent (`seat-stop-holder-silent.integration.test.ts`): its leader
 * and program by their lives, what a Stop of it came to, and the end of all the tests started.
 */

const SEAT = "held-1";
/** Well inside the holder's reconnect window, after which every seat of a lost holder ends whatever the Stop did. */
const ENDED_WITHIN_MS: number = DEFAULT_HOLDING_LIMITS.reconnectWindowMs / 2;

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

const ENDED_CLEAN: Stopped = {
  isKilled: true,
  isEndedInTime: true,
  end: { kind: "exit", seat: SEAT },
  running: [],
};

export type { StopAsked, Stopped };
export {
  ENDED_CLEAN,
  endWhatTestsStarted,
  lifeNow,
  mayRun,
  programAt,
  runArgvs,
  SEAT,
  signals,
  startSleeper,
  stoppedOf,
  untilMade,
};
