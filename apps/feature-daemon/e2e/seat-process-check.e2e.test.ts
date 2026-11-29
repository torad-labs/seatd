import type { ClientFailure } from "@seatd/client/client-failure";
import { afterEach, expect, test } from "@seatd/host/_seated-tests";
import { createContainmentMembershipMemory } from "@seatd/host/containment-membership.memory";
import { createProcessFactsMemory } from "@seatd/host/process-facts.memory";
import type { Result } from "@seatd/protocol/protocol-result";
import {
  readSeatProcessCheckResult,
  type SeatProcessCheckResult,
} from "@seatd/protocol/verb-seat-process-check";
import { collect, scriptSpec, start } from "#adapters/bun-terminal/_seat-launcher-fixtures.ts";
import { createBunTerminalAdapter } from "#adapters/bun-terminal/seat-launcher.adapter.ts";
import { createSeatProcessInspection } from "#adapters/process-observation/seat-process-inspection.adapter.ts";
import {
  hostFacts,
  hostObserver,
  processScopeFixture,
} from "#adapters/transcripts/_process-scope-fixtures.ts";
import { createProcessObserver } from "#adapters/transcripts/process-observation.adapter.ts";
import { parseScopeName } from "#kernel/scope-name.ts";
import { createCleanups } from "./_cleanups.ts";
import { refusalOf, unwrap } from "./_harness.ts";

const cleanups = createCleanups();
afterEach(cleanups.runAll);

const HOLD_SECONDS = 30;
const EXIT_SETTLE_MS = 5000;
const DRIVE_STEP_MS = 10;
/** One more than the scope scan's 64-process budget (process-observation.adapter.ts), so the scan cannot answer. */
const CROWD = 65;
const NEXT_TICK = 1n;
const CHILD_PID = /child:(?<pid>\d+)/u;
const FOREGROUND_CHILD_SCRIPT = [
  "sleep",
  String(HOLD_SECONDS),
  "&",
  "child=$!;",
  'echo "child:$child";',
  'wait "$child"',
].join(" ");
const BACKGROUND_CHILD_SCRIPT = [
  "set -m;",
  "sleep",
  String(HOLD_SECONDS),
  "&",
  "child=$!;",
  'echo "child:$child";',
  'wait "$child"',
].join(" ");

interface ProcessStat {
  readonly pgrp: number;
  readonly tty: number;
  readonly tpgid: number;
  readonly start: string;
}

interface LaunchedChild {
  readonly seat: Awaited<ReturnType<typeof start>>;
  readonly child: number;
}

/** `pid` as the host reads it: its group, terminal and that terminal's foreground group, and its start. */
function statOf(pid: number): ProcessStat {
  const read = hostFacts().fact(pid);
  if (read.kind !== "known") {
    throw new Error(`process ${pid} is not readable: ${read.kind}`);
  }
  const { group, terminal, foregroundGroup } = read.value;
  return { pgrp: group, tty: terminal, tpgid: foregroundGroup, start: read.value.start };
}

/** The process check as the daemon builds it, over the host's own reads. */
function hostInspection(): ReturnType<typeof createSeatProcessInspection> {
  return createSeatProcessInspection({ observer: hostObserver(), facts: hostFacts() });
}

async function withLaunchedChild<Result>(
  script: string,
  work: (launched: LaunchedChild) => Promise<Result>,
): Promise<Result> {
  using seat = await start(scriptSpec(script));
  const output = collect(seat);
  await output.waitFor("child:");
  const childText = CHILD_PID.exec(output.text())?.groups?.pid;
  if (childText === undefined) {
    seat.signal("SIGTERM");
    throw new Error(`the terminal program named no child: ${output.text()}`);
  }
  const child = Number(childText);
  try {
    return await work({ seat, child });
  } finally {
    process.kill(child, "SIGTERM");
    seat.signal("SIGTERM");
    await seat.exited;
  }
}

test("the public daemon socket distinguishes owned, foreign, missing and exited seat processes", async () => {
  const daemon = await cleanups.startDaemon({ launcher: createBunTerminalAdapter, clockStartMs: Date.now() });
  const spawned = unwrap(
    await daemon.host.spawn({
      seat: "process-query",
      provider: "/bin/sh",
      extraArgs: ["-c", "read -r line"],
    }),
  );
  const member = statOf(spawned.pid);
  const query = (
    seat: string,
    pid: number,
    procStart: string,
  ): Promise<Result<SeatProcessCheckResult, ClientFailure>> =>
    daemon.host.call("seatProcessCheck", {
      args: { seat, pid, procStart },
      read: readSeatProcessCheckResult,
    });
  expect(unwrap(await query("process-query", spawned.pid, member.start))).toMatchObject({
    seat: "process-query",
    pid: spawned.pid,
    procStart: member.start,
    state: "owned",
    isForeground: true,
  });
  const foreign = statOf(process.pid);
  expect(unwrap(await query("process-query", process.pid, foreign.start))).toMatchObject({
    state: "not-owned",
    isForeground: undefined,
  });
  expect(refusalOf(await query("missing-query", spawned.pid, member.start)).error).toBe("UNKNOWN_SEAT");
  unwrap(await daemon.host.write({ seat: "process-query", bytes: "done\n" }));
  const deadline = Date.now() + EXIT_SETTLE_MS;
  while (unwrap(await daemon.host.alive("process-query")).isAlive && Date.now() < deadline) {
    daemon.root.clock.advance(DRIVE_STEP_MS);
    await Bun.sleep(1);
  }
  expect(unwrap(await query("process-query", spawned.pid, member.start))).toMatchObject({
    state: "unknown",
    isForeground: undefined,
  });
});

test("seatProcessCheck proves an owned descendant and a foreground member that is not its leader", async () => {
  await withLaunchedChild(FOREGROUND_CHILD_SCRIPT, async ({ seat, child }) => {
    const root = statOf(seat.pid);
    const member = statOf(child);
    expect(member.pgrp).toBe(root.tpgid);
    expect(member.pgrp).not.toBe(child);
    expect(member.tty).toBe(root.tty);

    const inspection = hostInspection();
    expect(await inspection.check({ pid: seat.pid }, { pid: child, procStart: member.start })).toEqual({
      state: "owned",
      isForeground: true,
    });
  });
});

test("seatProcessCheck refuses a foreign neighbor and a reused PID identity", async () => {
  await withLaunchedChild(FOREGROUND_CHILD_SCRIPT, async ({ seat, child }) => {
    const foreign = Bun.spawn(["sleep", String(HOLD_SECONDS)], {
      stdin: "ignore",
      stdout: "ignore",
      stderr: "ignore",
    });
    try {
      const inspection = hostInspection();
      const member = statOf(child);
      const foreignStart = statOf(foreign.pid).start;
      expect(
        await inspection.check({ pid: seat.pid }, { pid: foreign.pid, procStart: foreignStart }),
      ).toEqual({
        state: "not-owned",
        isForeground: undefined,
      });
      expect(
        await inspection.check(
          {
            pid: seat.pid,
          },
          {
            pid: child,
            procStart: String(BigInt(member.start) + NEXT_TICK),
          },
        ),
      ).toEqual({ state: "not-owned", isForeground: undefined });
    } finally {
      foreign.kill("SIGTERM");
      await foreign.exited;
    }
  });
});

test("seatProcessCheck keeps a proven background member owned but not foreground", async () => {
  await withLaunchedChild(BACKGROUND_CHILD_SCRIPT, async ({ seat, child }) => {
    const root = statOf(seat.pid);
    const member = statOf(child);
    expect(member.pgrp).not.toBe(root.tpgid);
    const inspection = hostInspection();
    expect(await inspection.check({ pid: seat.pid }, { pid: child, procStart: member.start })).toEqual({
      state: "owned",
      isForeground: false,
    });
  });
});

function sleeper(): Bun.Subprocess {
  return Bun.spawn(["sleep", String(HOLD_SECONDS)], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
}

test("seatProcessCheck proves the wrapper and its foreground child in a scope past the scan's budget", async () => {
  await withLaunchedChild(FOREGROUND_CHILD_SCRIPT, async ({ seat, child }) => {
    // A seat whose tools crowd its scope, as claude-repo-4's did at 368 threads on November 18, 2026.
    const crowd = Array.from({ length: CROWD }, sleeper);
    const foreign = sleeper();
    try {
      // The foreign sleeper is in no scope the fixture holds, so the scope proves it outside.
      const scope = processScopeFixture(
        [seat.pid, child, ...crowd.map((sleeping) => sleeping.pid)].map((pid) => ({
          pid,
          startedAtMs: Date.now(),
        })),
      );
      const scopeName = parseScopeName(scope.scope);
      if (!scopeName.ok) {
        throw new Error("the process scope fixture has an invalid name");
      }
      const owner = { pid: seat.pid, scope: scopeName.value };
      expect(scope.observer.observe(owner, { isFresh: true })).toMatchObject({
        kind: "unknown",
        reason: expect.stringContaining("budget"),
      });
      const inspection = createSeatProcessInspection({ observer: scope.observer, facts: scope.facts });
      const check = async (pid: number): Promise<unknown> =>
        await inspection.check(owner, { pid, procStart: statOf(pid).start });
      expect(await check(seat.pid)).toEqual({ state: "owned", isForeground: true });
      expect(await check(child)).toEqual({ state: "owned", isForeground: true });
      expect(await check(foreign.pid)).toEqual({ state: "not-owned", isForeground: undefined });
    } finally {
      const sleepers = [...crowd, foreign];
      for (const sleeping of sleepers) {
        sleeping.kill("SIGTERM");
      }
      await Promise.all(sleepers.map((sleeping) => sleeping.exited));
    }
  });
});

test("seatProcessCheck makes unavailable or changing evidence unknown", async () => {
  await withLaunchedChild(FOREGROUND_CHILD_SCRIPT, async ({ seat, child }) => {
    const member = statOf(child);
    // A host whose table holds neither process.
    const nothing = createProcessFactsMemory();
    const unavailable = createProcessObserver({
      facts: nothing,
      membership: createContainmentMembershipMemory(),
    });
    expect(
      await createSeatProcessInspection({ observer: unavailable, facts: nothing }).check(
        { pid: seat.pid },
        { pid: child, procStart: member.start },
      ),
    ).toEqual({ state: "unknown", isForeground: undefined });

    const scope = processScopeFixture([
      { pid: seat.pid, startedAtMs: Date.now() },
      { pid: child, startedAtMs: Date.now() },
    ]);
    const scopeName = parseScopeName(scope.scope);
    if (!scopeName.ok) {
      throw new Error("the process scope fixture has an invalid name");
    }
    const owner = { pid: seat.pid, scope: scopeName.value };
    const candidate = { pid: child, procStart: member.start };
    // How many reads of the leader the ownership proof alone makes: the lineage walk, read twice.
    const before = scope.facts.readsOf(seat.pid);
    expect(scope.observer.lineage?.(owner, candidate).kind).toBe("descendant");
    const proofReads = scope.facts.readsOf(seat.pid) - before;
    // The leader reads as another life of its pid from the first read after the proof: the foreground's own reads.
    scope.facts.restart(seat.pid, { afterReads: proofReads });
    const inspection = createSeatProcessInspection({ observer: scope.observer, facts: scope.facts });
    expect(await inspection.check(owner, candidate)).toEqual({ state: "unknown", isForeground: undefined });
  });
});
