import { expect, test } from "bun:test";
import {
  makePrivateFolderSync,
  readTextSync,
  removeFolderSync,
  writeExecutableSync,
  writeOwnTextSync,
} from "../adapters/host-files/check-files.adapter.ts";
import { until } from "./_check-run-scene.ts";
import { type EndedNow, type ProcessWatch, watchProcesses } from "./check-processes.adapter.ts";

/*
 * How a forced end reads the process table, with `ps` as the edge. This protects that the end always comes back:
 * once `ps` stops answering it is given up on, what the run's last reading showed running is ended all the same, and
 * the end says it could not confirm it; and that with a table it can read, it ends the run's processes and says so.
 */

const TEST_MS = 30_000;
const WAIT_MS = 20_000;
const PS_FLAGS: readonly string[] = ["-A", "-ww", "-o", "pid=,ppid=,args="];
/** The file that, once in the fake's folder, makes it stop answering. */
const STUCK = "stuck";
/** Where each fake that stopped answering notes its pid, so the test ends any the end itself did not. */
const STUCK_PIDS = "stuck-pids";
/** An agent that is never started, so no process is taken for the run's agent. */
const NO_AGENT = "/nonexistent/agy";

/** A `ps` that answers as the system's does until `stuck` is in `folder`, and from then on never answers. */
function fakePs(folder: string): string {
  const path = `${folder}/ps`;
  const stuck = `echo $$ >> "${folder}/${STUCK_PIDS}"; exec tail -f /dev/null`;
  writeExecutableSync(path, `#!/bin/sh\nif [ -e "${folder}/${STUCK}" ]; then ${stuck}; fi\nexec ps "$@"\n`);
  return path;
}

/** Ends every fake `ps` in `folder` that stopped answering and is still waiting. */
function endStuck(folder: string): void {
  for (const pid of (readTextSync(`${folder}/${STUCK_PIDS}`) ?? "")
    .split("\n")
    .filter((line) => line !== "")) {
    try {
      process.kill(Number(pid), "SIGKILL");
    } catch (error: unknown) {
      // One the end's own bound on its read already ended is gone; anything else is a failure of the test.
      if (!(error instanceof Error && "code" in error && error.code === "ESRCH")) {
        throw error;
      }
    }
  }
}

/** What a forced end of a stand-in run did: whether the run was seen first, what the end answered, how it ended. */
interface Watched {
  readonly isSeen: boolean;
  readonly ended: EndedNow;
  readonly isTranslatorSeen: boolean;
  readonly signal: string;
}

/**
 * Starts a stand-in translator, a child of this process, watches it through the fake `ps` in a folder until it is
 * seen, then forces the end with `end`, which always runs, so the watch is always ended.
 */
async function forcedEnd(
  end: (scene: { readonly folder: string; readonly watch: ProcessWatch }) => EndedNow,
): Promise<Watched> {
  const folder = makePrivateFolderSync(Bun.env.TMPDIR ?? "/tmp", "seatd-check-ps-test-");
  const translator = Bun.spawn([process.execPath, "-e", "setInterval(() => undefined, 1_000_000)"], {
    stdio: ["ignore", "ignore", "ignore"],
  });
  try {
    const watch = watchProcesses(translator.pid, {
      mark: "SEATD_AGENT_CHECK_RUN=ps-test",
      agent: NO_AGENT,
      table: [fakePs(folder), ...PS_FLAGS],
    });
    const isSeen = await until(
      () => watch.seen().some((row) => row.pid === translator.pid),
      Date.now() + WAIT_MS,
    );
    const ended = end({ folder, watch });
    if (!isSeen) {
      // Never seen, so the end could not have ended it: end it here, and the test fails on what it saw.
      translator.kill("SIGTERM");
    }
    await translator.exited;
    return {
      isSeen,
      ended,
      isTranslatorSeen: ended.left.some((row) => row.pid === translator.pid),
      signal: String(translator.signalCode),
    };
  } finally {
    translator.kill("SIGKILL");
    endStuck(folder);
    removeFolderSync(folder);
  }
}

test(
  "a forced end whose ps never answers comes back, ends what the last reading showed and says it is unconfirmed",
  async () => {
    const watched = await forcedEnd(({ folder, watch }) => {
      writeOwnTextSync(`${folder}/${STUCK}`, "");
      return watch.endNow();
    });

    expect(watched).toMatchObject({
      isSeen: true,
      ended: { isConfirmed: false },
      isTranslatorSeen: true,
      signal: "SIGKILL",
    });
    expect(watched.ended.left).toHaveLength(1);
  },
  TEST_MS,
);

test(
  "a forced end that can read the table ends the run's processes and confirms none is left",
  async () => {
    const watched = await forcedEnd(({ watch }) => watch.endNow());

    expect(watched).toEqual({
      isSeen: true,
      ended: { left: [], isConfirmed: true },
      isTranslatorSeen: false,
      signal: "SIGKILL",
    });
  },
  TEST_MS,
);
