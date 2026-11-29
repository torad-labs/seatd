import { describe, expect, test } from "bun:test";
import { hostObserver } from "./_process-scope-fixtures.ts";
import { adapterFor, layoutOf, seatNamed, withHome } from "./_transcript-locator-fixtures.ts";
import { AN_HOUR_MS, BEGUN_SOON_AFTER_START_MS, PROCESS_START_MS, SECOND_MS } from "./_transcript-moments.ts";
import { codexRoot, writeRollout } from "./_transcript-rollouts.ts";
import { createTranscriptAdapter } from "./transcript.adapter.ts";

/** A seat's own rollout, begun a little after its process started and after a session in another workDir. */
const FIRST_SEAT_ROLLOUT_BEGUN_MS = 1200;
const LATER_SEAT_START_MS: number = PROCESS_START_MS + 60 * SECOND_MS;
/** How far before the stamped process start a session may begin, and how far after it, to be the seat's. */
const SKEW_REACH_MS = 5000;
const START_LATENCY_REACH_MS = 60_000;
/** A neighbour started this long after the seat, whose first turn is not taken yet. */
const LATER_NEIGHBOUR_STARTS_AFTER_MS = 70_000;
/** The rollout the seat writes with its first turn, after its neighbour's. */
const OWN_ROLLOUT_ONCE_WRITTEN_MS = 800;
/** Two seats a second apart each begin a rollout, the first before the second's process had started. */
const FIRST_WRITTEN_BEGUN_MS = 600;
const SECOND_WRITTEN_BEGUN_MS = 1600;

describe("codex seats started apart in one workDir each find the earliest rollout begun after their own start", () => {
  test("two seats in one workDir each locate the earliest rollout begun at or after their own process", () => {
    withHome((homeDir) => {
      const workDir = "/home/m/shared-checkout";
      const root = codexRoot(homeDir);
      const seats = {
        "builder-a": { provider: "codex", workDir, process: { pid: 5101, startedAtMs: PROCESS_START_MS } },
        "builder-b": {
          provider: "codex",
          workDir,
          process: { pid: 5102, startedAtMs: LATER_SEAT_START_MS },
        },
      } as const;
      // A seat that ran in this workDir an hour earlier, and a session in another workDir.
      writeRollout({
        root,
        sessionId: "earlier-seat",
        cwd: workDir,
        startedAtMs: PROCESS_START_MS - AN_HOUR_MS,
      });
      writeRollout({
        root,
        sessionId: "other-dir",
        cwd: "/home/m/elsewhere",
        startedAtMs: PROCESS_START_MS + BEGUN_SOON_AFTER_START_MS,
      });
      const ownA = writeRollout({
        root,
        sessionId: "seat-a",
        cwd: workDir,
        startedAtMs: PROCESS_START_MS + FIRST_SEAT_ROLLOUT_BEGUN_MS,
        userText: "[from lead] task for a",
      });
      const ownB = writeRollout({
        root,
        sessionId: "seat-b",
        cwd: workDir,
        startedAtMs: LATER_SEAT_START_MS + SECOND_MS,
        userText: "[from lead] task for b",
      });
      const adapter = adapterFor(homeDir, seats);

      expect(adapter.locate(seatNamed("builder-a"))).toEqual({ path: ownA });
      expect(adapter.locate(seatNamed("builder-b"))).toEqual({ path: ownB });
      const forB = adapter.normalize("[from lead] task for b");
      expect(
        adapter.countMatches(ownB, { fromByte: 0, toByte: adapter.size(ownB) ?? 0, normalized: forB }),
      ).toBe(1);
      expect(
        adapter.countMatches(ownA, { fromByte: 0, toByte: adapter.size(ownA) ?? 0, normalized: forB }),
      ).toBe(0);
    });
  });
});

describe("a codex seat finds a rollout begun inside the window its process start opens, and none outside it", () => {
  test("a session begun up to 5 s before the daemon stamped the process start is the seat's, and no earlier", () => {
    withHome((homeDir) => {
      const workDir = "/home/m/shared-checkout";
      const root = codexRoot(homeDir);
      const seats = {
        "builder-a": { provider: "codex", workDir, process: { pid: 5101, startedAtMs: PROCESS_START_MS } },
      } as const;
      const adapter = adapterFor(homeDir, seats);
      writeRollout({
        root,
        sessionId: "too-early",
        cwd: workDir,
        startedAtMs: PROCESS_START_MS - SKEW_REACH_MS - 1,
      });
      expect(adapter.locate(seatNamed("builder-a"))).toBeUndefined();
      const skewed = writeRollout({
        root,
        sessionId: "skewed",
        cwd: workDir,
        startedAtMs: PROCESS_START_MS - SKEW_REACH_MS,
      });
      expect(adapter.locate(seatNamed("builder-a"))?.path).toBe(skewed);
    });
  });

  test("a session created up to 60 s after the process start is the seat's, and no later", () => {
    withHome((homeDir) => {
      const workDir = "/home/m/shared-checkout";
      const root = codexRoot(homeDir);
      const seats = {
        "builder-a": { provider: "codex", workDir, process: { pid: 5101, startedAtMs: PROCESS_START_MS } },
      } as const;
      const adapter = adapterFor(homeDir, seats);
      writeRollout({
        root,
        sessionId: "too-late",
        cwd: workDir,
        startedAtMs: PROCESS_START_MS + START_LATENCY_REACH_MS + 1,
      });
      expect(adapter.locate(seatNamed("builder-a"))).toBeUndefined();
      const slow = writeRollout({
        root,
        sessionId: "slow-start",
        cwd: workDir,
        startedAtMs: PROCESS_START_MS + START_LATENCY_REACH_MS,
      });
      expect(adapter.locate(seatNamed("builder-a"))?.path).toBe(slow);
    });
  });
});

describe("a codex seat with no turn yet takes no neighbour's rollout", () => {
  test("a seat with no turn yet does not take a neighbour's started later, and finds its own once written", () => {
    withHome((homeDir) => {
      const workDir = "/home/m/shared-checkout";
      const root = codexRoot(homeDir);
      const later = { pid: 5102, startedAtMs: PROCESS_START_MS + LATER_NEIGHBOUR_STARTS_AFTER_MS };
      const seats = {
        "builder-a": { provider: "codex", workDir, process: { pid: 5101, startedAtMs: PROCESS_START_MS } },
        "builder-b": { provider: "codex", workDir, process: later },
      } as const;
      const adapter = adapterFor(homeDir, seats);
      expect(adapter.locate(seatNamed("builder-a"))).toBeUndefined();
      // The neighbour takes its first turn while builder-a has had none.
      const neighbours = writeRollout({
        root,
        sessionId: "seat-b",
        cwd: workDir,
        startedAtMs: later.startedAtMs + BEGUN_SOON_AFTER_START_MS,
        userText: "[from lead] task for b",
      });
      expect(adapter.locate(seatNamed("builder-a"))).toBeUndefined();
      expect(adapter.locate(seatNamed("builder-b"))?.path).toBe(neighbours);
      // The same neighbour seen alone, with no live list to compare against, is still out of reach.
      const alone = createTranscriptAdapter({
        processObserver: hostObserver(),
        homeDir,
        layoutOf,
        getDeclaration: () => ({ provider: "codex", workDir }),
        getProcess: () => seats["builder-a"].process,
      });
      expect(alone.locate(seatNamed("builder-a"))).toBeUndefined();
      // Codex writes the rollout with the session's first turn, stamped with when the session was created.
      const own = writeRollout({
        root,
        sessionId: "seat-a",
        cwd: workDir,
        startedAtMs: PROCESS_START_MS + OWN_ROLLOUT_ONCE_WRITTEN_MS,
      });
      expect(adapter.locate(seatNamed("builder-a"))?.path).toBe(own);
      expect(adapter.locate(seatNamed("builder-b"))?.path).toBe(neighbours);
    });
  });
});

describe("codex seats started a second apart in one workDir", () => {
  test("two seats started a second apart in one workDir find no rollout rather than guess whose is whose", () => {
    withHome((homeDir) => {
      const workDir = "/home/m/shared-checkout";
      const root = codexRoot(homeDir);
      const seats = {
        "builder-a": { provider: "codex", workDir, process: { pid: 5101, startedAtMs: PROCESS_START_MS } },
        "builder-b": {
          provider: "codex",
          workDir,
          process: { pid: 5102, startedAtMs: PROCESS_START_MS + SECOND_MS },
        },
      } as const;
      const adapter = adapterFor(homeDir, seats);
      const first = writeRollout({
        root,
        sessionId: "first-written",
        cwd: workDir,
        startedAtMs: PROCESS_START_MS + FIRST_WRITTEN_BEGUN_MS,
        userText: "[from lead] task for a",
      });
      expect(adapter.locate(seatNamed("builder-a"))).toBeUndefined();
      expect(adapter.locate(seatNamed("builder-b"))).toBeUndefined();
      writeRollout({
        root,
        sessionId: "second-written",
        cwd: workDir,
        startedAtMs: PROCESS_START_MS + SECOND_WRITTEN_BEGUN_MS,
        userText: "[from lead] task for b",
      });
      expect(adapter.locate(seatNamed("builder-a"))).toBeUndefined();
      expect(adapter.locate(seatNamed("builder-b"))).toBeUndefined();
      expect(adapter.keepsTranscript(seatNamed("builder-a"))).toBe(true);
      expect(first).toContain("first-written");
    });
  });
});
