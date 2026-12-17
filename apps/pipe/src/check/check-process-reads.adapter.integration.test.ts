import { expect, test } from "bun:test";
import type { Read } from "@seatd/host/process-facts.port";
import type {
  Delivery,
  ExactProcess,
  GroupPresence,
  PidOnly,
  Presence,
  ProcessGroup,
  ProcessSignals,
} from "@seatd/host/process-signals.port";
import { hostSignals } from "../composition/platform.ts";
import { until } from "./_check-run-scene.ts";
import { type ProcessWatch, watchProcesses } from "./check-processes.adapter.ts";
import type { ProcessRow } from "./check-processes.policy.ts";

/*
 * A check run's end when the host fails one of its process reads, as `ps` and the process table do under load on
 * macOS. The host's reads are the edge, faked around the real ones; the translator and the command under it are real
 * processes. This protects that one failed read never leaves a run's process running: the translator is ended through
 * its handle when its life was never read, a process whose life was not read when first seen is read again and ended,
 * even once the translator has exited and it is under the translator no more, and a presence the host cannot say still
 * lets a sweep learn what runs under the translator.
 */

const TEST_MS = 30_000;
const WAIT_MS = 20_000;
/** An agent that is never started, so no process is taken for the run's agent. */
const NO_AGENT = "/nonexistent/agy";
/** A stand-in translator with one command under it, as the agent's would be. */
const TRANSLATOR: readonly string[] = ["/bin/sh", "-c", "sleep 600 & wait"];
/** A stand-in translator with one command under it, that exits once its stdin is closed. */
const EXITING_TRANSLATOR: readonly string[] = ["/bin/sh", "-c", "sleep 600 & read line"];
/** A stand-in translator with nothing under it. */
const LONE_TRANSLATOR: readonly string[] = ["sleep", "600"];
const UNREAD: Read<never> = { kind: "unreadable", reason: "the host did not answer" };

/** Which host reads fail: the `nth` life read of `pid` when `isLifeMissed` says so; every presence read when asked. */
interface Failing {
  isLifeMissed(pid: number, nth: number): boolean;
  readonly isPresenceUnknown: boolean;
}

/** The stand-in translator, as the host reads fail around it: its pid, and its exit once this process reaped it. */
interface StandIn {
  readonly pid: number;
  readonly exitCode: number | null;
}

/** The host's process reads and signals, except the reads `failing` names, which the host cannot answer. */
function failingReads(failing: Failing): ProcessSignals {
  const real = hostSignals();
  const reads = new Map<number, number>();
  return {
    lifeOf: (pid: number): Read<ExactProcess> => {
      const nth = (reads.get(pid) ?? 0) + 1;
      reads.set(pid, nth);
      if (failing.isLifeMissed(pid, nth)) {
        return UNREAD;
      }
      return real.lifeOf(pid);
    },
    presenceOf: (target: ExactProcess | PidOnly): Presence => {
      if (failing.isPresenceUnknown) {
        return "unknown";
      }
      return real.presenceOf(target);
    },
    signal: (target: ExactProcess, name: string): Delivery => real.signal(target, name),
    groupPresenceOf: (pgid: number): GroupPresence => real.groupPresenceOf(pgid),
    signalGroup: (group: ProcessGroup, name: string): Delivery => real.signalGroup(group, name),
  };
}

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error: unknown) {
    return !(error instanceof Error && "code" in error && error.code === "ESRCH");
  }
}

/** Kills `pid` if it still runs; one already gone is no failure. */
function killIfRunning(pid: number): void {
  try {
    process.kill(pid, "SIGKILL");
  } catch (error: unknown) {
    if (!(error instanceof Error && "code" in error && error.code === "ESRCH")) {
      throw error;
    }
  }
}

/** What ending a stand-in run did. */
interface Ended {
  /** Whether the command under the translator was seen before the end. */
  readonly isSeen: boolean;
  /** The signal that ended the translator, or "null" when it was not ended. */
  readonly signal: string;
  /** Whether the command under the translator is gone after the end; true when there was none. */
  readonly isCommandGone: boolean;
  /** What the end said is still running. */
  readonly left: readonly ProcessRow[];
}

/**
 * Starts the stand-in `translator`, watches it through the host reads `failing` fakes, waits, when `isSeenFirst`,
 * until the command under it is seen, lets the translator exit first when `isExitFirst`, by closing its stdin, and
 * ends the run as it ends after the agent; then kills whatever is left.
 */
async function endedRun(input: {
  readonly translator: readonly string[];
  readonly isSeenFirst: boolean;
  readonly isExitFirst?: boolean;
  failing(translator: StandIn): Failing;
}): Promise<Ended> {
  const translator = Bun.spawn([...input.translator], { stdio: ["pipe", "ignore", "ignore"] });
  const watch: ProcessWatch = watchProcesses(translator, {
    mark: "SEATD_AGENT_CHECK_RUN=reads-test",
    agent: NO_AGENT,
    signals: failingReads(input.failing(translator)),
  });
  const commandOf = (): number => watch.seen().find((row) => row.ppid === translator.pid)?.pid ?? 0;
  try {
    const isSeen = input.isSeenFirst && (await until(() => commandOf() !== 0, Date.now() + WAIT_MS));
    const command = commandOf();
    if (input.isExitFirst === true) {
      await translator.stdin.end();
      await translator.exited;
    }
    const left = await watch.endAll(translator.exited);
    const isCommandGone = await until(() => command === 0 || !isRunning(command), Date.now() + WAIT_MS);
    return { isSeen, signal: String(translator.signalCode), isCommandGone, left };
  } finally {
    translator.kill("SIGKILL");
    for (const row of watch.seen()) {
      killIfRunning(row.pid);
    }
  }
}

test(
  "a run whose life read of the translator fails still ends the translator, through its handle",
  async () => {
    const ended = await endedRun({
      translator: LONE_TRANSLATOR,
      isSeenFirst: false,
      failing: (translator: StandIn): Failing => ({
        isLifeMissed: (pid: number): boolean => pid === translator.pid,
        isPresenceUnknown: false,
      }),
    });

    expect(ended.signal).toBe("SIGTERM");
  },
  TEST_MS,
);

test(
  "a command whose first life read fails and whose next one answers is ended at the end of the run",
  async () => {
    const ended = await endedRun({
      translator: TRANSLATOR,
      isSeenFirst: true,
      failing: (translator: StandIn): Failing => ({
        isLifeMissed: (pid: number, nth: number): boolean => pid !== translator.pid && nth === 1,
        isPresenceUnknown: false,
      }),
    });

    expect(ended).toMatchObject({ isSeen: true, signal: "SIGTERM", isCommandGone: true, left: [] });
  },
  TEST_MS,
);

test(
  "a sweep that cannot say whether the translator is there still learns the command under it, and the end kills it",
  async () => {
    const ended = await endedRun({
      translator: TRANSLATOR,
      isSeenFirst: true,
      failing: (): Failing => ({ isLifeMissed: (): boolean => false, isPresenceUnknown: true }),
    });

    expect(ended).toMatchObject({ isSeen: true, signal: "SIGTERM", isCommandGone: true, left: [] });
  },
  TEST_MS,
);

test(
  "a command whose life read fails while the translator runs, and answers once it has exited, is ended at the end",
  async () => {
    const ended = await endedRun({
      translator: EXITING_TRANSLATOR,
      isSeenFirst: true,
      isExitFirst: true,
      failing: (translator: StandIn): Failing => ({
        isLifeMissed: (pid: number): boolean => pid !== translator.pid && translator.exitCode === null,
        isPresenceUnknown: false,
      }),
    });

    expect(ended).toMatchObject({ isSeen: true, isCommandGone: true, left: [] });
  },
  TEST_MS,
);
