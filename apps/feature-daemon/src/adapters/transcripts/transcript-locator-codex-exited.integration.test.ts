import { describe, expect, test } from "bun:test";
import {
  adapterFor,
  placeOf,
  ROLLOUTS_ELSEWHERE,
  type SeatFixture,
  seatNamed,
  withHome,
} from "./_transcript-locator-fixtures.ts";
import {
  AN_HOUR_MS,
  BEGUN_SOON_AFTER_START_MS,
  LATER_SEAT_ROLLOUT_BEGUN_MS,
  PROCESS_START_MS,
  RESTARTED_SEAT_ROLLOUT_BEGUN_MS,
  RESTARTED_SEAT_START_MS,
  SECOND_MS,
} from "./_transcript-moments.ts";
import { codexRoot, writeRollout } from "./_transcript-rollouts.ts";
import type { KnownSeatProcess, ProcessPlace } from "./transcript.adapter.ts";

describe("a codex neighbour that exited still contends for the rollout its start finds", () => {
  test("a neighbour that exited still contends for the rollout its start finds, so the later seat never takes it", () => {
    withHome((homeDir) => {
      const workDir = "/home/m/shared-checkout";
      const root = codexRoot(homeDir);
      const exitedA = { pid: 5101, startedAtMs: PROCESS_START_MS };
      writeRollout({
        root,
        sessionId: "seat-a",
        cwd: workDir,
        startedAtMs: PROCESS_START_MS + BEGUN_SOON_AFTER_START_MS,
      });
      writeRollout({
        root,
        sessionId: "seat-b",
        cwd: workDir,
        startedAtMs: PROCESS_START_MS + LATER_SEAT_ROLLOUT_BEGUN_MS,
      });
      const recorded: string[] = [];
      const processB = { pid: 5102, startedAtMs: PROCESS_START_MS + 2 * SECOND_MS };
      const seats: Readonly<Record<string, SeatFixture>> = {
        "builder-a": { provider: "codex", workDir },
        "builder-b": { provider: "codex", workDir, process: processB },
      };
      const adapter = adapterFor(homeDir, seats, {
        recordsInto: recorded,
        listing: () => [
          {
            seat: seatNamed("builder-a"),
            process: exitedA,
            place: placeOf("codex", workDir),
            isRunning: false,
          },
          {
            seat: seatNamed("builder-b"),
            process: processB,
            place: placeOf("codex", workDir),
            isRunning: true,
          },
        ],
      });

      expect(adapter.locate(seatNamed("builder-b"))).toBeUndefined();
      expect(adapter.runningSession(seatNamed("builder-b"))).toBeUndefined();
      expect(recorded).toEqual([]);
    });
  });
});

describe("a codex seat restarted within reach of its earlier process", () => {
  test("a seat restarted within reach of its earlier process does not take that process's rollout as its own", () => {
    withHome((homeDir) => {
      const workDir = "/home/m/shared-checkout";
      const root = codexRoot(homeDir);
      writeRollout({
        root,
        sessionId: "first-process",
        cwd: workDir,
        startedAtMs: PROCESS_START_MS + BEGUN_SOON_AFTER_START_MS,
      });
      writeRollout({
        root,
        sessionId: "second-process",
        cwd: workDir,
        startedAtMs: PROCESS_START_MS + RESTARTED_SEAT_ROLLOUT_BEGUN_MS,
      });
      const adapter = adapterFor(
        homeDir,
        {
          "builder-a": {
            provider: "codex",
            workDir,
            process: { pid: 5102, startedAtMs: PROCESS_START_MS + RESTARTED_SEAT_START_MS },
          },
        },
        {
          others: [
            {
              seat: seatNamed("builder-a"),
              process: { pid: 5101, startedAtMs: PROCESS_START_MS },
              place: placeOf("codex", workDir),
              isRunning: false,
            },
          ],
        },
      );
      expect(adapter.locate(seatNamed("builder-a"))).toBeUndefined();
    });
  });
});

describe("an exited codex neighbour contends only with the rollout its start finds", () => {
  test("an exited neighbour contends only with the rollout its start finds, never through its seat's pin", () => {
    withHome((homeDir) => {
      const workDir = "/home/m/shared-checkout";
      const root = codexRoot(homeDir);
      const own = writeRollout({
        root,
        sessionId: "seat-b",
        cwd: workDir,
        startedAtMs: PROCESS_START_MS + BEGUN_SOON_AFTER_START_MS,
      });
      // builder-a's seat now pins builder-b's rollout, but the process the daemon knows for it is long gone.
      const adapter = adapterFor(
        homeDir,
        {
          "builder-a": { provider: "codex", workDir, harnessSessionId: "seat-b" },
          "builder-b": { provider: "codex", workDir, process: { pid: 5102, startedAtMs: PROCESS_START_MS } },
        },
        {
          others: [
            {
              seat: seatNamed("builder-a"),
              process: { pid: 5101, startedAtMs: PROCESS_START_MS - AN_HOUR_MS },
              place: placeOf("codex", workDir),
              isRunning: false,
            },
          ],
        },
      );

      expect(adapter.locate(seatNamed("builder-b"))?.path).toBe(own);
    });
  });
});

describe("a codex neighbour that exited contends as it was launched, not as its seat is declared since", () => {
  test("a neighbour that exited contends as it was launched, though its seat is declared since as another provider or in another workDir", () => {
    withHome((homeDir) => {
      const workDir = "/home/m/shared-checkout";
      const root = codexRoot(homeDir);
      // builder-a's rollout begins shortly after it starts, so it is the earliest in both processes' windows.
      writeRollout({
        root,
        sessionId: "seat-a",
        cwd: workDir,
        startedAtMs: PROCESS_START_MS + BEGUN_SOON_AFTER_START_MS,
      });
      writeRollout({
        root,
        sessionId: "seat-b",
        cwd: workDir,
        startedAtMs: PROCESS_START_MS + LATER_SEAT_ROLLOUT_BEGUN_MS,
      });
      const processB = { pid: 5102, startedAtMs: PROCESS_START_MS + 2 * SECOND_MS };
      const listed: readonly KnownSeatProcess[] = [
        {
          seat: seatNamed("builder-a"),
          process: { pid: 5101, startedAtMs: PROCESS_START_MS },
          place: placeOf("codex", workDir),
          isRunning: false,
        },
        {
          seat: seatNamed("builder-b"),
          process: processB,
          place: placeOf("codex", workDir),
          isRunning: true,
        },
      ];
      const redeclarations: readonly SeatFixture[] = [
        { provider: "shell", workDir },
        { provider: "claude", workDir },
        { provider: "codex", workDir: "/home/m/other-checkout" },
      ];
      for (const redeclared of redeclarations) {
        const seats: Readonly<Record<string, SeatFixture>> = {
          "builder-a": redeclared,
          "builder-b": { provider: "codex", workDir, process: processB },
        };
        const recorded: string[] = [];
        const adapter = adapterFor(homeDir, seats, { listing: () => listed, recordsInto: recorded });

        expect(adapter.locate(seatNamed("builder-b"))).toBeUndefined();
        expect(adapter.runningSession(seatNamed("builder-b"))).toBeUndefined();
        expect(recorded).toEqual([]);
      }
    });
  });
});

describe("a neighbour launched as no harness that files rollouts in the seat's folders does not contend", () => {
  test("a neighbour launched as no harness, as one that files no rollouts in the seat's folders, or in another workDir does not contend, though its seat is declared since as codex in the seat's workDir", () => {
    withHome((homeDir) => {
      const workDir = "/home/m/shared-checkout";
      const own = writeRollout({
        root: codexRoot(homeDir),
        sessionId: "seat-b",
        cwd: workDir,
        startedAtMs: PROCESS_START_MS + LATER_SEAT_ROLLOUT_BEGUN_MS,
      });
      const seats: Readonly<Record<string, SeatFixture>> = {
        "builder-a": { provider: "codex", workDir },
        "builder-b": {
          provider: "codex",
          workDir,
          process: { pid: 5102, startedAtMs: PROCESS_START_MS + 2 * SECOND_MS },
        },
      };
      const places: readonly ProcessPlace[] = [
        placeOf("shell", workDir),
        placeOf("claude", workDir),
        { provider: undefined, workDir },
        { provider: ROLLOUTS_ELSEWHERE, workDir },
        placeOf("codex", "/home/m/other-checkout"),
      ];
      for (const place of places) {
        const adapter = adapterFor(homeDir, seats, {
          others: [
            {
              seat: seatNamed("builder-a"),
              process: { pid: 5101, startedAtMs: PROCESS_START_MS },
              place,
              isRunning: false,
            },
          ],
        });
        expect(adapter.locate(seatNamed("builder-b"))?.path).toBe(own);
      }
    });
  });
});
