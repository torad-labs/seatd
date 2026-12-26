import { expect, test } from "bun:test";
import {
  makePrivateFolderSync,
  readTextSync,
  removeFolderSync,
  writeExecutableSync,
  writeOwnTextSync,
} from "../adapters/host-files/check-files.adapter.ts";
import { until } from "./_check-run-scene.ts";
import { type ProcessWatch, watchProcesses } from "./check-processes.adapter.ts";
import type { EndedNow } from "./check-table.adapter.ts";

/*
 * How a forced end reads the process table, with `ps` as the edge and a stand-in translator, a shell of this process
 * with a command under it. This protects that the end always comes back: once `ps` stops answering it is given up
 * on, the translator is ended through its own handle, what the last reading showed under it is ended by pid, and the
 * end says it could not confirm it, or that no reading had finished; and that with a table it can read, it ends the
 * run's processes and says none is left.
 */

const TEST_MS = 30_000;
const WAIT_MS = 20_000;
const PS_FLAGS: readonly string[] = ["-A", "-ww", "-o", "pid=,ppid=,args="];
/** The file that, once in the fake's folder, makes it stop answering. */
const STUCK = "stuck";
/** The file that, once in the fake's folder, makes it fail. */
const FAILING = "failing";
/** Where each fake that stopped answering notes its pid, so the test ends any the end itself did not. */
const STUCK_PIDS = "stuck-pids";
/** An agent that is never started, so no process is taken for the run's agent. */
const NO_AGENT = "/nonexistent/agy";
/** A stand-in translator with one command under it, as the agent's would be. */
const TRANSLATOR: readonly string[] = ["/bin/sh", "-c", "sleep 600 & wait"];
/** A stand-in translator with nothing under it, for an end that knows nothing but the translator. */
const LONE_TRANSLATOR: readonly string[] = ["sleep", "600"];

/**
 * A `ps` that answers as the system's does until `stuck` is in `folder`, and from then on never answers, or until
 * `failing` is, and from then on lists nothing and exits 1.
 */
function fakePs(folder: string): string {
  const path = `${folder}/ps`;
  const stuck = `echo $$ >> "${folder}/${STUCK_PIDS}"; exec tail -f /dev/null`;
  const checks = [
    `if [ -e "${folder}/${STUCK}" ]; then ${stuck}; fi`,
    `if [ -e "${folder}/${FAILING}" ]; then exit 1; fi`,
  ];
  writeExecutableSync(path, `#!/bin/sh\n${checks.join("\n")}\nexec ps "$@"\n`);
  return path;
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

/** What a forced end of a stand-in run did. */
interface Watched {
  /** Whether the command under the translator was seen before the end. */
  readonly isSeen: boolean;
  readonly ended: EndedNow;
  /** The pid of the command under the translator, as seen, or 0 when it was not. */
  readonly command: number;
  /** How the translator ended. */
  readonly signal: string;
  /** Whether the command under the translator is gone after the end. */
  readonly isCommandGone: boolean;
}

/**
 * Starts the stand-in `translator`, watches it through the fake `ps` in a folder, waits, when `isSeenFirst`, until
 * the command under it is seen, then forces the end with `end`, which always runs, so the watch is always ended.
 */
async function forcedEnd(
  input: { readonly translator: readonly string[]; readonly isSeenFirst: boolean },
  end: (scene: {
    readonly folder: string;
    readonly watch: ProcessWatch;
    readonly exited: Promise<unknown>;
  }) => EndedNow | Promise<EndedNow>,
): Promise<Watched> {
  const folder = makePrivateFolderSync(Bun.env.TMPDIR ?? "/tmp", "seatd-check-ps-test-");
  const translator = Bun.spawn([...input.translator], { stdio: ["ignore", "ignore", "ignore"] });
  const watch = watchProcesses(translator, {
    mark: "SEATD_AGENT_CHECK_RUN=ps-test",
    agent: NO_AGENT,
    table: [fakePs(folder), ...PS_FLAGS],
  });
  const commandOf = (): number => watch.seen().find((row) => row.ppid === translator.pid)?.pid ?? 0;
  try {
    const isSeen = input.isSeenFirst && (await until(() => commandOf() !== 0, Date.now() + WAIT_MS));
    const command = commandOf();
    const ended = await end({ folder, watch, exited: translator.exited });
    await translator.exited;
    const isCommandGone = await until(() => command === 0 || !isRunning(command), Date.now() + WAIT_MS);
    return { isSeen, ended, command, signal: String(translator.signalCode), isCommandGone };
  } finally {
    translator.kill("SIGKILL");
    for (const row of watch.seen()) {
      killIfRunning(row.pid);
    }
    for (const pid of (readTextSync(`${folder}/${STUCK_PIDS}`) ?? "")
      .split("\n")
      .filter((one) => one !== "")) {
      killIfRunning(Number(pid));
    }
    removeFolderSync(folder);
  }
}

test(
  "a forced end whose ps stops answering ends the translator by its handle and what the last reading showed",
  async () => {
    const watched = await forcedEnd({ translator: TRANSLATOR, isSeenFirst: true }, ({ folder, watch }) => {
      writeOwnTextSync(`${folder}/${STUCK}`, "");
      return watch.endNow();
    });

    expect(watched).toMatchObject({
      isSeen: true,
      ended: { isConfirmed: false, hasReading: true },
      signal: "SIGKILL",
      isCommandGone: true,
    });
    expect(watched.ended.left.map((row) => row.pid)).toEqual([watched.command]);
  },
  TEST_MS,
);

test(
  "a forced end before any reading finished, its ps not answering, still ends the translator by its handle",
  async () => {
    const watched = await forcedEnd(
      { translator: LONE_TRANSLATOR, isSeenFirst: false },
      ({ folder, watch }) => {
        writeOwnTextSync(`${folder}/${STUCK}`, "");
        return watch.endNow();
      },
    );

    expect(watched).toMatchObject({
      ended: { left: [], isConfirmed: false, hasReading: false },
      signal: "SIGKILL",
    });
  },
  TEST_MS,
);

test(
  "a forced end that can read the table ends the run's processes and confirms none is left",
  async () => {
    const watched = await forcedEnd({ translator: TRANSLATOR, isSeenFirst: true }, ({ watch }) =>
      watch.endNow(),
    );

    expect(watched).toMatchObject({
      isSeen: true,
      ended: { left: [], isConfirmed: true, hasReading: true },
      signal: "SIGKILL",
      isCommandGone: true,
    });
  },
  TEST_MS,
);

test(
  "a ps that fails is no answer that nothing runs, and the run's end still ends what the last reading showed",
  async () => {
    const said: string[] = [];
    const watched = await forcedEnd(
      { translator: TRANSLATOR, isSeenFirst: true },
      async ({ folder, watch, exited }) => {
        writeOwnTextSync(`${folder}/${FAILING}`, "");
        await watch.running().catch((error: unknown) => said.push(String(error)));
        return { left: await watch.endAll(exited), isConfirmed: false, hasReading: true };
      },
    );

    expect(said).toHaveLength(1);
    expect(said[0]).toContain("exited 1");
    expect(watched).toMatchObject({ isSeen: true, signal: "SIGKILL", isCommandGone: true });
    expect(watched.ended.left.map((row) => row.pid)).toEqual([watched.command]);
  },
  TEST_MS,
);
