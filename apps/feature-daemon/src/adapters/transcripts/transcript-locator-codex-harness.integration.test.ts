import { describe, expect, test } from "bun:test";
import { mkdirSync, rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import {
  adapterFor,
  ROLLOUTS_BESIDE_CODEX,
  ROLLOUTS_IN_ONE_AGENT,
  ROLLOUTS_THROUGH_LINK,
  SCOUT_AGENT_ROOT,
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
import type { KnownSeatProcess } from "./transcript.adapter.ts";

describe("a neighbour launched as a harness that files its rollouts in one of the seat's folders", () => {
  test("a neighbour launched as a harness that files its rollouts in one of the seat's folders contends as codex does", () => {
    withHome((homeDir) => {
      const workDir = "/home/m/shared-checkout";
      writeRollout({
        root: codexRoot(homeDir),
        sessionId: "seat-b",
        cwd: workDir,
        startedAtMs: PROCESS_START_MS + LATER_SEAT_ROLLOUT_BEGUN_MS,
      });
      const adapter = adapterFor(
        homeDir,
        {
          "builder-b": {
            provider: "codex",
            workDir,
            process: { pid: 5102, startedAtMs: PROCESS_START_MS + 2 * SECOND_MS },
          },
        },
        {
          others: [
            {
              seat: seatNamed("builder-a"),
              process: { pid: 5101, startedAtMs: PROCESS_START_MS },
              place: { provider: ROLLOUTS_BESIDE_CODEX, workDir },
              isRunning: false,
            },
          ],
        },
      );
      expect(adapter.locate(seatNamed("builder-b"))).toBeUndefined();
    });
  });
});

describe("a neighbour whose harness names one of codex's folders another way", () => {
  test("a neighbour whose harness names one of codex's folders another way, through its `*` root or through a symlink, contends, whichever of the two seats looks", () => {
    withHome((homeDir) => {
      const workDir = "/home/m/shared-checkout";
      symlinkSync(join(homeDir, ".codex"), join(homeDir, ".linked"));
      const configured = [
        { provider: ROLLOUTS_IN_ONE_AGENT, root: join(homeDir, SCOUT_AGENT_ROOT) },
        { provider: ROLLOUTS_THROUGH_LINK, root: join(homeDir, ".linked", "sessions") },
      ];
      for (const { provider, root } of configured) {
        rmSync(join(homeDir, ".openclaw"), { recursive: true, force: true });
        rmSync(join(homeDir, ".codex"), { recursive: true, force: true });
        mkdirSync(join(homeDir, ".codex"));
        writeRollout({
          root,
          sessionId: "neighbour-or-seat",
          cwd: workDir,
          startedAtMs: PROCESS_START_MS + LATER_SEAT_ROLLOUT_BEGUN_MS,
        });
        const earlier = { pid: 5101, startedAtMs: PROCESS_START_MS };
        const later = { pid: 5102, startedAtMs: PROCESS_START_MS + 2 * SECOND_MS };
        // Codex's seat looks, with the configured harness's process beside it, and then the other way round.
        const lookers = [
          { seat: { provider: "codex", workDir, process: later }, neighbour: provider },
          { seat: { provider, workDir, process: later }, neighbour: "codex" },
        ];
        for (const looker of lookers) {
          const adapter = adapterFor(
            homeDir,
            { "builder-b": looker.seat },
            {
              others: [
                {
                  seat: seatNamed("builder-a"),
                  process: earlier,
                  place: { provider: looker.neighbour, workDir },
                  isRunning: false,
                },
              ],
            },
          );
          expect(adapter.locate(seatNamed("builder-b"))).toBeUndefined();
          expect(adapter.runningSession(seatNamed("builder-b"))).toBeUndefined();
        }
      }
    });
  });
});

describe("a neighbour the daemon cannot say was launched as what", () => {
  test("a neighbour the daemon cannot say was launched as what contends as if it ran codex in the seat's workDir, whatever its seat is declared as", () => {
    withHome((homeDir) => {
      const workDir = "/home/m/shared-checkout";
      const root = codexRoot(homeDir);
      writeRollout({
        root,
        sessionId: "unplaced-b",
        cwd: workDir,
        startedAtMs: PROCESS_START_MS + BEGUN_SOON_AFTER_START_MS,
      });
      writeRollout({
        root,
        sessionId: "seat-a",
        cwd: workDir,
        startedAtMs: PROCESS_START_MS + RESTARTED_SEAT_ROLLOUT_BEGUN_MS,
      });
      const seats = {
        "builder-a": {
          provider: "codex",
          workDir,
          process: { pid: 5101, startedAtMs: PROCESS_START_MS + RESTARTED_SEAT_START_MS },
        },
      } as const;
      const unplaced: KnownSeatProcess = {
        seat: seatNamed("builder-b"),
        process: { pid: 5102, startedAtMs: PROCESS_START_MS },
        place: undefined,
        isRunning: true,
      };

      const undeclared = adapterFor(homeDir, seats, { others: [unplaced] });
      expect(undeclared.locate(seatNamed("builder-a"))).toBeUndefined();
      expect(undeclared.runningSession(seatNamed("builder-a"))).toBeUndefined();

      // Its seat's declaration, damaged or naming another provider or workDir, places it no better.
      const damaged = adapterFor(
        homeDir,
        { ...seats, "builder-b": { provider: "codex", workDir: "/home/m/other-checkout" } },
        { others: [unplaced], damaged: ["builder-b"] },
      );
      expect(damaged.locate(seatNamed("builder-a"))).toBeUndefined();
      const redeclarations: readonly SeatFixture[] = [
        { provider: "shell", workDir },
        { provider: "codex", workDir: "/home/m/other-checkout" },
      ];
      for (const redeclared of redeclarations) {
        const adapter = adapterFor(homeDir, { ...seats, "builder-b": redeclared }, { others: [unplaced] });
        expect(adapter.locate(seatNamed("builder-a"))).toBeUndefined();
      }
    });
  });
});

describe("a neighbour with no declaration that started out of reach", () => {
  test("a neighbour with no declaration that started out of reach does not contend", () => {
    withHome((homeDir) => {
      const workDir = "/home/m/shared-checkout";
      const own = writeRollout({
        root: codexRoot(homeDir),
        sessionId: "seat-a",
        cwd: workDir,
        startedAtMs: PROCESS_START_MS + BEGUN_SOON_AFTER_START_MS,
      });
      const adapter = adapterFor(
        homeDir,
        {
          "builder-a": { provider: "codex", workDir, process: { pid: 5101, startedAtMs: PROCESS_START_MS } },
        },
        {
          others: [
            {
              seat: seatNamed("builder-b"),
              process: { pid: 5102, startedAtMs: PROCESS_START_MS - AN_HOUR_MS },
              place: undefined,
              isRunning: true,
            },
          ],
        },
      );
      expect(adapter.locate(seatNamed("builder-a"))?.path).toBe(own);
    });
  });
});
