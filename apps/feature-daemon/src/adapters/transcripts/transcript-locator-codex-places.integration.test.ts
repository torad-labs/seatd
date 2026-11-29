import { describe, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import {
  adapterFor,
  placeOf,
  type SeatFixture,
  seatNamed,
  type TranscriptAdapter,
  withHome,
} from "./_transcript-locator-fixtures.ts";
import {
  BEGUN_SOON_AFTER_START_MS,
  LATER_SEAT_ROLLOUT_BEGUN_MS,
  PROCESS_START_MS,
  SECOND_MS,
} from "./_transcript-moments.ts";
import { codexRoot, writeRollout } from "./_transcript-rollouts.ts";
import type { KnownSeatProcess, ProcessPlace } from "./transcript.adapter.ts";

describe("a codex seat declared elsewhere since its process started looks where that process was launched", () => {
  test("a seat declared elsewhere since its process started looks for its rollout where that process was launched, against the processes launched there", () => {
    withHome((homeDir) => {
      const workDir = "/home/m/shared-checkout";
      const own = writeRollout({
        root: codexRoot(homeDir),
        sessionId: "seat-a",
        cwd: workDir,
        startedAtMs: PROCESS_START_MS + BEGUN_SOON_AFTER_START_MS,
      });
      const processA = { pid: 5101, startedAtMs: PROCESS_START_MS };
      const processC = { pid: 5103, startedAtMs: PROCESS_START_MS + SECOND_MS };
      const seats: Readonly<Record<string, SeatFixture>> = {
        "builder-a": { provider: "codex", workDir: "/home/m/other-checkout", process: processA },
        "builder-c": { provider: "codex", workDir, process: processC },
      };
      const runningA: KnownSeatProcess = {
        seat: seatNamed("builder-a"),
        process: processA,
        place: placeOf("codex", workDir),
        isRunning: true,
      };
      const alone = adapterFor(homeDir, seats, { listing: () => [runningA] });
      expect(alone.locate(seatNamed("builder-a"))?.path).toBe(own);

      // A neighbour launched there a second later finds the same rollout from its start, so it is neither one's.
      const runningC: KnownSeatProcess = {
        seat: seatNamed("builder-c"),
        process: processC,
        place: placeOf("codex", workDir),
        isRunning: true,
      };
      const contended = adapterFor(homeDir, seats, { listing: () => [runningA, runningC] });
      expect(contended.locate(seatNamed("builder-a"))).toBeUndefined();
    });
  });
});

describe("a codex seat whose process was launched as another provider finds no rollout from its start", () => {
  test("a seat whose process was launched as another provider finds no rollout from its start, though its seat is declared codex since", () => {
    withHome((homeDir) => {
      const workDir = "/home/m/shared-checkout";
      writeRollout({
        root: codexRoot(homeDir),
        sessionId: "begun-nearby",
        cwd: workDir,
        startedAtMs: PROCESS_START_MS + BEGUN_SOON_AFTER_START_MS,
      });
      const processA = { pid: 5101, startedAtMs: PROCESS_START_MS };
      const adapter = adapterFor(
        homeDir,
        { "builder-a": { provider: "codex", workDir, process: processA } },
        {
          listing: () => [
            {
              seat: seatNamed("builder-a"),
              process: processA,
              place: placeOf("shell", workDir),
              isRunning: true,
            },
          ],
        },
      );
      expect(adapter.locate(seatNamed("builder-a"))).toBeUndefined();
      expect(adapter.runningSession(seatNamed("builder-a"))).toBeUndefined();
    });
  });
});

describe("a codex neighbour contends in the directory its place names", () => {
  test("a neighbour contends in the directory its place names, written through `..` or not, not the one its seat declares", () => {
    withHome((homeDir) => {
      // Real directories, so a place written through `..` resolves as the harness would take it.
      const workDir = join(homeDir, "checkouts", "shared-checkout");
      const otherDir = join(homeDir, "checkouts", "other-checkout");
      mkdirSync(workDir, { recursive: true });
      mkdirSync(otherDir, { recursive: true });
      const own = writeRollout({
        root: codexRoot(homeDir),
        sessionId: "seat-b",
        cwd: workDir,
        startedAtMs: PROCESS_START_MS + LATER_SEAT_ROLLOUT_BEGUN_MS,
      });
      const seats: Readonly<Record<string, SeatFixture>> = {
        "builder-a": { provider: "codex", workDir: otherDir },
        "builder-b": {
          provider: "codex",
          workDir,
          process: { pid: 5102, startedAtMs: PROCESS_START_MS + 2 * SECOND_MS },
        },
      };
      const neighbourAt = (place: ProcessPlace): TranscriptAdapter =>
        adapterFor(homeDir, seats, {
          others: [
            {
              seat: seatNamed("builder-a"),
              process: { pid: 5101, startedAtMs: PROCESS_START_MS },
              place,
              isRunning: true,
            },
          ],
        });

      for (const contendedDir of [workDir, `${otherDir}/../shared-checkout`]) {
        const contended = neighbourAt(placeOf("codex", contendedDir));
        expect(contended.locate(seatNamed("builder-b"))).toBeUndefined();
      }
      const elsewhere = neighbourAt(placeOf("codex", otherDir));
      expect(elsewhere.locate(seatNamed("builder-b"))?.path).toBe(own);
    });
  });
});

describe("a codex neighbour whose launch lets it work anywhere contends in every workDir", () => {
  test("a neighbour whose launch lets it work anywhere contends in every workDir, as one the daemon cannot place does", () => {
    withHome((homeDir) => {
      const workDir = "/home/m/shared-checkout";
      const own = writeRollout({
        root: codexRoot(homeDir),
        sessionId: "seat-b",
        cwd: workDir,
        startedAtMs: PROCESS_START_MS + LATER_SEAT_ROLLOUT_BEGUN_MS,
      });
      const seats: Readonly<Record<string, SeatFixture>> = {
        "builder-b": {
          provider: "codex",
          workDir,
          process: { pid: 5102, startedAtMs: PROCESS_START_MS + 2 * SECOND_MS },
        },
      };
      const neighbourAt = (place: ProcessPlace): TranscriptAdapter =>
        adapterFor(homeDir, seats, {
          others: [
            {
              seat: seatNamed("builder-a"),
              process: { pid: 5101, startedAtMs: PROCESS_START_MS },
              place,
              isRunning: false,
            },
          ],
        });

      const placed = neighbourAt(placeOf("codex", "/home/m/other-checkout"));
      expect(placed.locate(seatNamed("builder-b"))?.path).toBe(own);
      const anywhere = neighbourAt(placeOf("codex", undefined));
      expect(anywhere.locate(seatNamed("builder-b"))).toBeUndefined();
      expect(anywhere.runningSession(seatNamed("builder-b"))).toBeUndefined();
    });
  });
});

describe("a codex seat whose launch lets it work anywhere looks in its declared workDir", () => {
  test("a seat whose launch lets it work anywhere looks for its rollout in its declared workDir, as one the daemon cannot place does", () => {
    withHome((homeDir) => {
      const workDir = "/home/m/shared-checkout";
      const own = writeRollout({
        root: codexRoot(homeDir),
        sessionId: "seat-a",
        cwd: workDir,
        startedAtMs: PROCESS_START_MS + BEGUN_SOON_AFTER_START_MS,
      });
      const processA = { pid: 5101, startedAtMs: PROCESS_START_MS };
      const seats: Readonly<Record<string, SeatFixture>> = {
        "builder-a": { provider: "codex", workDir, process: processA },
      };
      const placedAt = (place: ProcessPlace | undefined): TranscriptAdapter =>
        adapterFor(homeDir, seats, {
          listing: () => [{ seat: seatNamed("builder-a"), process: processA, place, isRunning: true }],
        });

      expect(
        placedAt(placeOf("codex", "/home/m/other-checkout")).locate(seatNamed("builder-a")),
      ).toBeUndefined();
      expect(placedAt(placeOf("codex", undefined)).locate(seatNamed("builder-a"))?.path).toBe(own);
      expect(placedAt(undefined).locate(seatNamed("builder-a"))?.path).toBe(own);
    });
  });
});
