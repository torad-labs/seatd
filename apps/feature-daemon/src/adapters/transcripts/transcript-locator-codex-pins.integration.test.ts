import { describe, expect, test } from "bun:test";
import { linkSync } from "node:fs";
import { processScopeFixture } from "./_process-scope-fixtures.ts";
import {
  adapterFor,
  placeOf,
  type SeatFixture,
  seatNamed,
  withAsyncHome,
  withHome,
} from "./_transcript-locator-fixtures.ts";
import { AN_HOUR_MS, BEGUN_SOON_AFTER_START_MS, PROCESS_START_MS, SECOND_MS } from "./_transcript-moments.ts";
import { codexRoot, holdRollouts, writeRollout } from "./_transcript-rollouts.ts";
import type { KnownSeatProcess, ProcessPlace } from "./transcript.adapter.ts";

/** A rollout begun a moment after its process started, and a second process started two hours after the first. */
const ROLLOUT_BEGUN_MS = 600;
const TWO_HOURS_MS = 7_200_000;

test("runtime writers override stale pins while read-only history and another config home are ignored", async () => {
  await withAsyncHome(async (homeDir) => {
    const workDir = "/work/shared";
    const own = writeRollout({
      root: codexRoot(homeDir),
      sessionId: "actual",
      cwd: workDir,
      startedAtMs: PROCESS_START_MS,
    });
    writeRollout({
      root: codexRoot(homeDir),
      sessionId: "stale",
      cwd: workDir,
      startedAtMs: PROCESS_START_MS,
    });
    const elsewhere = writeRollout({
      root: `${homeDir}/elsewhere`,
      sessionId: "elsewhere",
      cwd: workDir,
      startedAtMs: PROCESS_START_MS,
    });
    {
      await using reader = await holdRollouts([own], [], { isReadOnly: true });
      await using writer = await holdRollouts([own, elsewhere]);
      const scope = processScopeFixture([writer.process]);
      const readerScope = processScopeFixture([reader.process], {
        scope: "seatd-spawn-reader.scope",
        membership: scope.membership,
      });
      const recorded: string[] = [];
      const adapter = adapterFor(
        homeDir,
        {
          "builder-a": {
            provider: "codex",
            workDir,
            harnessSessionId: "stale",
            process: { ...writer.process, scope: scope.scope },
          },
          reader: { provider: "codex", workDir, process: { ...reader.process, scope: readerScope.scope } },
        },
        { recordsInto: recorded, processObserver: scope.observer },
      );
      expect(adapter.locate(seatNamed("builder-a"))?.path).toBe(own);
      expect(adapter.runningSession(seatNamed("builder-a"))?.sessionId).toBe("actual");
      expect(recorded).toContain("builder-a:actual");
    }
  });
});

test("two live runtime writers of the same rollout claim neither seat's transcript", async () => {
  await withAsyncHome(async (homeDir) => {
    const workDir = "/work/shared";
    const shared = writeRollout({
      root: codexRoot(homeDir),
      sessionId: "shared",
      cwd: workDir,
      startedAtMs: PROCESS_START_MS,
    });
    const alias = shared.replace("-shared.jsonl", "-alias.jsonl");
    linkSync(shared, alias);
    for (const secondPath of [shared, alias]) {
      await using first = await holdRollouts([shared]);
      await using second = await holdRollouts([secondPath]);
      const recorded: string[] = [];
      const adapter = adapterFor(
        homeDir,
        {
          "builder-a": { provider: "codex", workDir, process: first.process },
          "builder-b": { provider: "codex", workDir, harnessSessionId: "shared", process: second.process },
        },
        { recordsInto: recorded },
      );
      expect(adapter.locate(seatNamed("builder-a"))).toBeUndefined();
      expect(adapter.locate(seatNamed("builder-b"))).toBeUndefined();
      expect(recorded).toEqual([]);
    }
  });
});

test("a process with several writable sessions is left ambiguous instead of taking its old pin", async () => {
  await withAsyncHome(async (homeDir) => {
    const workDir = "/work/shared";
    const first = writeRollout({
      root: codexRoot(homeDir),
      sessionId: "first",
      cwd: workDir,
      startedAtMs: PROCESS_START_MS,
    });
    const second = writeRollout({
      root: codexRoot(homeDir),
      sessionId: "second",
      cwd: workDir,
      startedAtMs: PROCESS_START_MS,
    });
    await using writer = await holdRollouts([first, second]);
    const adapter = adapterFor(homeDir, {
      "builder-a": { provider: "codex", workDir, harnessSessionId: "first", process: writer.process },
    });
    expect(adapter.locate(seatNamed("builder-a"))).toBeUndefined();
    expect(adapter.runningSession(seatNamed("builder-a"))).toBeUndefined();
  });
});

describe("a listing of seat processes that fails leaves every codex seat without a rollout", () => {
  test("a listing of seat processes that fails leaves every codex seat without a rollout, pinned or not", () => {
    withHome((homeDir) => {
      const workDir = "/home/m/shared-checkout";
      const root = codexRoot(homeDir);
      writeRollout({
        root,
        sessionId: "seat-a",
        cwd: workDir,
        startedAtMs: PROCESS_START_MS + BEGUN_SOON_AFTER_START_MS,
      });
      writeRollout({
        root,
        sessionId: "pinned-b",
        cwd: workDir,
        startedAtMs: PROCESS_START_MS - AN_HOUR_MS,
      });
      const adapter = adapterFor(
        homeDir,
        {
          "builder-a": { provider: "codex", workDir, process: { pid: 5101, startedAtMs: PROCESS_START_MS } },
          "builder-b": { provider: "codex", workDir, harnessSessionId: "pinned-b" },
        },
        {
          listing: () => {
            throw new Error("the seat registry is closed");
          },
        },
      );
      expect(adapter.locate(seatNamed("builder-a"))).toBeUndefined();
      expect(adapter.locate(seatNamed("builder-b"))).toBeUndefined();
    });
  });
});

describe("a pinned codex rollout stays its seat's", () => {
  test("a pinned rollout stays its seat's, and a neighbour whose process start would find it finds none", () => {
    withHome((homeDir) => {
      const workDir = "/home/m/shared-checkout";
      const root = codexRoot(homeDir);
      const pinned = writeRollout({
        root,
        sessionId: "pinned-session",
        cwd: workDir,
        startedAtMs: PROCESS_START_MS + ROLLOUT_BEGUN_MS,
      });
      const seats = {
        "builder-a": {
          provider: "codex",
          workDir,
          harnessSessionId: "pinned-session",
          process: { pid: 5101, startedAtMs: PROCESS_START_MS },
        },
        "builder-b": {
          provider: "codex",
          workDir,
          process: { pid: 5102, startedAtMs: PROCESS_START_MS + 2 * SECOND_MS },
        },
      } as const;
      const adapter = adapterFor(homeDir, seats);
      expect(adapter.locate(seatNamed("builder-a"))?.path).toBe(pinned);
      expect(adapter.locate(seatNamed("builder-b"))).toBeUndefined();

      // Two seats pinned to one rollout cannot both be writing it, and neither is told it is theirs.
      const twicePinned = adapterFor(homeDir, {
        "builder-a": seats["builder-a"],
        "builder-b": { ...seats["builder-b"], harnessSessionId: "pinned-session" },
      });
      expect(twicePinned.locate(seatNamed("builder-a"))).toBeUndefined();
      expect(twicePinned.locate(seatNamed("builder-b"))).toBeUndefined();

      // However far apart the two processes started.
      const pinnedHoursApart = adapterFor(homeDir, {
        "builder-a": seats["builder-a"],
        "builder-b": {
          provider: "codex",
          workDir,
          harnessSessionId: "pinned-session",
          process: { pid: 5102, startedAtMs: PROCESS_START_MS + TWO_HOURS_MS },
        },
      });
      expect(pinnedHoursApart.locate(seatNamed("builder-a"))).toBeUndefined();
      expect(pinnedHoursApart.locate(seatNamed("builder-b"))).toBeUndefined();
    });
  });
});

describe("two live codex seats pinned to one rollout", () => {
  test("two live seats pinned to one rollout contend however their launches place them, each looking", () => {
    withHome((homeDir) => {
      const workDir = "/home/m/shared-checkout";
      const pinned = writeRollout({
        root: codexRoot(homeDir),
        sessionId: "shared-session",
        cwd: workDir,
        startedAtMs: PROCESS_START_MS - AN_HOUR_MS,
      });
      const processA = { pid: 5101, startedAtMs: PROCESS_START_MS };
      const processB = { pid: 5102, startedAtMs: PROCESS_START_MS + TWO_HOURS_MS };
      const seats: Readonly<Record<string, SeatFixture>> = {
        "builder-a": { provider: "codex", workDir, harnessSessionId: "shared-session", process: processA },
        "builder-b": { provider: "codex", workDir, harnessSessionId: "shared-session", process: processB },
      };
      // Each process was launched resuming the session.
      const listingWith =
        (
          placeOfA: ProcessPlace,
          options: { readonly isRunningA: boolean },
        ): (() => readonly KnownSeatProcess[]) =>
        (): readonly KnownSeatProcess[] => [
          {
            seat: seatNamed("builder-a"),
            process: processA,
            place: placeOfA,
            isRunning: options.isRunningA,
            launchedSessionId: "shared-session",
          },
          {
            seat: seatNamed("builder-b"),
            process: processB,
            place: placeOf("codex", workDir),
            isRunning: true,
            launchedSessionId: "shared-session",
          },
        ];
      const placesOfA = [placeOf("codex", "/home/m/other-checkout"), placeOf("shell", workDir)];
      for (const placeOfA of placesOfA) {
        const adapter = adapterFor(homeDir, seats, { listing: listingWith(placeOfA, { isRunningA: true }) });
        expect(adapter.locate(seatNamed("builder-a"))).toBeUndefined();
        expect(adapter.locate(seatNamed("builder-b"))).toBeUndefined();
        expect(adapter.runningSession(seatNamed("builder-b"))).toBeUndefined();
      }

      // Once A's process exits, its seat's pin may name a later process's session, so B's pin is B's.
      const exited = adapterFor(homeDir, seats, {
        listing: listingWith(placeOf("codex", "/home/m/other-checkout"), { isRunningA: false }),
      });
      expect(exited.locate(seatNamed("builder-b"))?.path).toBe(pinned);
    });
  });
});

describe("a seat in another workDir, or one that is not codex, does not contend for the seat's rollout", () => {
  test("a seat in another workDir, or one that is not codex, does not contend for the seat's rollout", () => {
    withHome((homeDir) => {
      const workDir = "/home/m/shared-checkout";
      const seatProcess = { pid: 5101, startedAtMs: PROCESS_START_MS };
      const own = writeRollout({
        root: codexRoot(homeDir),
        sessionId: "seat-a",
        cwd: workDir,
        startedAtMs: PROCESS_START_MS + ROLLOUT_BEGUN_MS,
      });
      const adapter = adapterFor(homeDir, {
        "builder-a": { provider: "codex", workDir, process: seatProcess },
        "builder-b": {
          provider: "codex",
          workDir: "/home/m/other-checkout",
          process: { pid: 5102, startedAtMs: PROCESS_START_MS },
        },
        "builder-c": { provider: "claude", workDir, process: { pid: 5103, startedAtMs: PROCESS_START_MS } },
      });
      expect(adapter.locate(seatNamed("builder-a"))?.path).toBe(own);
      expect(adapter.locate(seatNamed("builder-b"))).toBeUndefined();
    });
  });
});
