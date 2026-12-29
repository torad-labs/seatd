import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { testsOn } from "@seatd/host/_platform-tests";
import { STRAY_PROGRAM } from "@seatd/host/_stray-world";
import { createMemoryLogger, type MemoryLogger } from "@seatd/host/logger.memory";
import type { ExactProcess } from "@seatd/host/process-signals.port";
import type { SeatSignal } from "#features/seats/seat.types.ts";
import type { PidIdentity, TreeStop } from "#features/seats/seat-pipe.port.ts";
import type { ScopeLaunch } from "#features/seats/seat-scopes.port.ts";
import { parseSeatName } from "#kernel/seat-name.ts";
import {
  endAll,
  hostFacts,
  pidsOver,
  programArgv,
  type Started,
  sessionScopesOf,
  startIn,
} from "./_session-worlds.ts";
import { createTreeStop } from "./tree-stop.adapter.ts";

/*
 * The stop of a seat's program that its scope no longer holds, over real processes on this host: it ends that program
 * and all below it but what it is told to spare, by their descent alone, and touches nothing once that very program has
 * ended.
 */

/** Programs started, stopped and killed on a loaded host. */
const TREE_STOP_TEST_MS = 60_000;
/** How long a program has to end by its hangup before it is killed. */
const STOP_TIMEOUT_MS = 300;
/** How often a program is looked at for what it starts, or becomes. */
const LOOK_MS = 10;
/** A program macOS runs as root for any user, whose fact and children it refuses this one. */
const SETUID_PROGRAM: readonly string[] = ["/usr/bin/top", "-l", "0", "-s", "5"];

setDefaultTimeout(TREE_STOP_TEST_MS);

/** A tree stop over this host's processes, and what it logged. */
function treeStop(signal = pidsOver(hostFacts).signal): {
  readonly trees: TreeStop;
  readonly logger: MemoryLogger;
} {
  const logger = createMemoryLogger();
  const trees = createTreeStop({
    facts: hostFacts,
    pids: { signal },
    logger,
    stopTimeoutMs: STOP_TIMEOUT_MS,
    ownProcesses: () => [{ pid: process.pid }],
  });
  return { trees, logger };
}

/** What a program is started with in the seat `raw`'s scope, which it carries wherever it then runs. */
function launchOf(raw: string): ScopeLaunch {
  const seat = parseSeatName(raw);
  if (!seat.ok) {
    throw new Error(`bad seat name ${raw}`);
  }
  const launch = sessionScopesOf(`/tmp/seatd-tree-stop-${crypto.randomUUID()}`).prepare(seat.value, {});
  if (launch === undefined) {
    throw new Error(`no launch for ${raw}`);
  }
  return launch;
}

function identityOf(pid: number): ExactProcess {
  const identity = hostFacts.identity(pid);
  if (identity.kind !== "known") {
    throw new Error(`the program ${pid} is not running`);
  }
  return { pid, start: identity.value.start };
}

function isRunning(pid: number): boolean {
  return hostFacts.identity(pid).kind === "known";
}

const noneSpared = (): readonly [] => [];

/** The first process `pid` starts, once it has. */
async function firstChildOf(pid: number): Promise<number> {
  const children = hostFacts.children(pid);
  if (children.kind === "known" && children.value[0] !== undefined) {
    return children.value[0];
  }
  await Bun.sleep(LOOK_MS);
  return await firstChildOf(pid);
}

/** Settles once macOS refuses this user the fact of `pid`, as it does from when the process runs a setuid program. */
async function refusedFactOf(pid: number): Promise<void> {
  if (hostFacts.fact(pid).kind !== "unreadable") {
    await Bun.sleep(LOOK_MS);
    await refusedFactOf(pid);
  }
}

describe("the stop of a program and what it started", () => {
  test("ends both, though the program ignores its hangup or its child runs in another session or scope", async () => {
    const inner = launchOf("tree-inner");
    const started: Started = { subprocesses: [], pids: [], scopes: new Set([inner.scope]) };
    try {
      for (const [how, argv] of [
        ["ignores its hangup", programArgv({ kind: "ignoresStop" })],
        ["its child in another session", [...STRAY_PROGRAM, "own-session"]],
        ["its child in another scope", programArgv({ kind: "nests", inner })],
      ] as const) {
        const { leader, child } = await startIn(started, { launch: launchOf("tree"), argv });
        expect([leader, child].map(isRunning), how).toEqual([true, true]);
        expect(await treeStop().trees.stopTree(identityOf(leader), noneSpared), how).toBe("stopped");
        expect([leader, child].map(isRunning), how).toEqual([false, false]);
      }
    } finally {
      await endAll(started);
    }
  });

  test("goes on to the kill when the system refuses it a signal, which it logs once for each process", async () => {
    const started: Started = { subprocesses: [], pids: [], scopes: new Set() };
    const { signal } = pidsOver(hostFacts);
    const refusingHangup = (target: PidIdentity, sent: SeatSignal): Promise<void> => {
      if (sent === "SIGHUP" || sent === "SIGCONT") {
        return Promise.reject(new Error("the system refused it"));
      }
      return signal(target, sent);
    };
    try {
      const { leader, child } = await startIn(started, {
        launch: launchOf("tree-refused"),
        argv: [...STRAY_PROGRAM, "idle"],
      });
      const { trees, logger } = treeStop(refusingHangup);
      expect(await trees.stopTree(identityOf(leader), noneSpared)).toBe("stopped");
      expect([leader, child].map(isRunning)).toEqual([false, false]);
      const refused = logger.lines().filter((line) => line.message === "a stop could not signal a process");
      expect(new Set(refused.map(({ fields }) => fields?.pid))).toEqual(new Set([leader, child]));
      expect(refused).toHaveLength(2);
    } finally {
      await endAll(started);
    }
  });
});

describe("the stop of a program leaves alone", () => {
  test("a program it is told to spare, and what that one started, though both are below it", async () => {
    const started: Started = { subprocesses: [], pids: [], scopes: new Set() };
    try {
      const { leader, child } = await startIn(started, {
        launch: launchOf("tree-outer"),
        argv: [...STRAY_PROGRAM, "nested", "/bin/sh", "-c", '"$@" & wait', "sh"],
      });
      const below = await firstChildOf(child);
      started.pids.push(below);
      const { trees } = treeStop();
      expect(await trees.stopTree(identityOf(leader), () => [identityOf(child)])).toBe("stopped");
      expect([leader, child, below].map(isRunning)).toEqual([false, true, true]);
    } finally {
      await endAll(started);
    }
  });

  test("another process that has the program's pid, and answers that the program is gone", async () => {
    const started: Started = { subprocesses: [], pids: [], scopes: new Set() };
    try {
      const { leader, child } = await startIn(started, {
        launch: launchOf("tree-reused"),
        argv: [...STRAY_PROGRAM, "idle"],
      });
      const { start } = identityOf(leader);
      expect(await treeStop().trees.stopTree({ pid: leader, start: `1${start}` }, noneSpared)).toBe("gone");
      expect([leader, child].map(isRunning)).toEqual([true, true]);
    } finally {
      await endAll(started);
    }
  });
});

testsOn("darwin", () => {
  test("the stop of a setuid program ends it, though macOS refuses this user its fact", async () => {
    const program = Bun.spawn([...SETUID_PROGRAM], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
    try {
      await refusedFactOf(program.pid);
      expect(await treeStop().trees.stopTree(identityOf(program.pid), noneSpared)).toBe("stopped");
      expect(isRunning(program.pid)).toBe(false);
    } finally {
      program.kill("SIGKILL");
      await program.exited;
    }
  });
});
