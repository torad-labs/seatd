import { describe, expect, test } from "bun:test";
import { appendFileSync } from "node:fs";
import { join } from "node:path";
import {
  adapterFor,
  jsonLines,
  seatNamed,
  symlinkedWorkDir,
  withHome,
  writeFile,
} from "./_transcript-locator-fixtures.ts";
import { LONE_ROLLOUT_BEGUN_MS, PROCESS_START_MS, SECOND_MS } from "./_transcript-moments.ts";
import { codexRoot, utcParts, writeRollout } from "./_transcript-rollouts.ts";

/** The second seat's process starts this long after the first's, and a rollout is begun a moment after a start. */
const SECOND_SEAT_STARTS_AFTER_MS = 120_000;
const OWN_ROLLOUT_BEGUN_MS = 700;
/** How much of a session_meta line is on disk while it is still being written: part of its JSON, not all. */
const PARTIAL_LINE_LENGTH = 40;
const A_DAY_MS = 86_400_000;

describe("a codex seat whose workDir is declared through a symlink", () => {
  test("a workDir declared through a symlink finds the rollout whether Codex records the link or the directory", () => {
    withHome((homeDir) => {
      const { realDir, linkDir } = symlinkedWorkDir(homeDir);
      const root = codexRoot(homeDir);
      const seats = {
        "builder-a": {
          provider: "codex",
          workDir: linkDir,
          process: { pid: 5101, startedAtMs: PROCESS_START_MS },
        },
        "builder-b": {
          provider: "codex",
          workDir: realDir,
          process: { pid: 5102, startedAtMs: PROCESS_START_MS + SECOND_SEAT_STARTS_AFTER_MS },
        },
      } as const;
      const adapter = adapterFor(homeDir, seats);
      const ownA = writeRollout({
        root,
        sessionId: "seat-a",
        cwd: realDir,
        startedAtMs: PROCESS_START_MS + OWN_ROLLOUT_BEGUN_MS,
      });
      const ownB = writeRollout({
        root,
        sessionId: "seat-b",
        cwd: linkDir,
        startedAtMs: PROCESS_START_MS + SECOND_SEAT_STARTS_AFTER_MS + SECOND_MS,
      });
      expect(adapter.locate(seatNamed("builder-a"))?.path).toBe(ownA);
      expect(adapter.locate(seatNamed("builder-b"))?.path).toBe(ownB);

      // Seats one directory apart through the link contend as seats in one workDir do.
      const together = adapterFor(homeDir, {
        "builder-a": seats["builder-a"],
        "builder-b": { ...seats["builder-b"], process: { pid: 5102, startedAtMs: PROCESS_START_MS } },
      });
      expect(together.locate(seatNamed("builder-a"))).toBeUndefined();
      expect(together.locate(seatNamed("builder-b"))).toBeUndefined();
    });
  });
});

describe("a codex rollout with a first line still being written", () => {
  test("a first line still being written is read again once it is whole", () => {
    withHome((homeDir) => {
      const workDir = "/home/m/shared-checkout";
      const seats = {
        "builder-a": { provider: "codex", workDir, process: { pid: 5101, startedAtMs: PROCESS_START_MS } },
      } as const;
      const adapter = adapterFor(homeDir, seats);
      const { day, stamp } = utcParts(PROCESS_START_MS + SECOND_MS);
      const path = join(codexRoot(homeDir), day, `rollout-${stamp}-seat-a.jsonl`);
      const meta = JSON.stringify({
        type: "session_meta",
        payload: { timestamp: new Date(PROCESS_START_MS + SECOND_MS).toISOString(), cwd: workDir },
      });
      writeFile(path, "");
      expect(adapter.locate(seatNamed("builder-a"))).toBeUndefined();
      appendFileSync(path, meta.slice(0, PARTIAL_LINE_LENGTH));
      expect(adapter.locate(seatNamed("builder-a"))).toBeUndefined();
      appendFileSync(path, `${meta.slice(PARTIAL_LINE_LENGTH)}\n`);
      expect(adapter.locate(seatNamed("builder-a"))?.path).toBe(path);
    });
  });
});

describe("codex rollouts in an openclaw agent's home", () => {
  test("rollouts in an openclaw agent's codex home are found too", () => {
    withHome((homeDir) => {
      const workDir = "/home/m/shared-checkout";
      const seats = {
        "builder-a": { provider: "codex", workDir, process: { pid: 5101, startedAtMs: PROCESS_START_MS } },
      } as const;
      const root = join(homeDir, ".openclaw", "agents", "eliforge", "agent", "codex-home", "sessions");
      const own = writeRollout({
        root,
        sessionId: "seat-a",
        cwd: workDir,
        startedAtMs: PROCESS_START_MS + OWN_ROLLOUT_BEGUN_MS,
      });
      expect(adapterFor(homeDir, seats).locate(seatNamed("builder-a"))?.path).toBe(own);
    });
  });
});

describe("a codex rollout filed more than a day before the process started", () => {
  test("a rollout filed more than a day before the process started is never walked", () => {
    withHome((homeDir) => {
      const workDir = "/home/m/shared-checkout";
      const seats = {
        "builder-a": { provider: "codex", workDir, process: { pid: 5101, startedAtMs: PROCESS_START_MS } },
      } as const;
      // Its session_meta claims a start after the process, but its day folder is three days earlier.
      const misfiled = join(codexRoot(homeDir), "2026/10/13", "rollout-2026-10-13T12-00-01-misfiled.jsonl");
      writeFile(
        misfiled,
        jsonLines([
          {
            type: "session_meta",
            payload: { timestamp: new Date(PROCESS_START_MS + SECOND_MS).toISOString(), cwd: workDir },
          },
        ]),
      );
      expect(adapterFor(homeDir, seats).locate(seatNamed("builder-a"))).toBeUndefined();
    });
  });
});

describe("a codex seat with a pinned rollout, or with no running process", () => {
  test("a pinned rollout on disk wins, and a pin with no rollout falls back to the process's", () => {
    withHome((homeDir) => {
      const workDir = "/home/m/shared-checkout";
      const root = codexRoot(homeDir);
      const resumed = writeRollout({
        root,
        sessionId: "resumed-session",
        cwd: workDir,
        startedAtMs: PROCESS_START_MS - A_DAY_MS,
      });
      const fresh = writeRollout({
        root,
        sessionId: "fresh-session",
        cwd: workDir,
        startedAtMs: PROCESS_START_MS + LONE_ROLLOUT_BEGUN_MS,
      });
      const seatProcess = { pid: 5101, startedAtMs: PROCESS_START_MS };
      const pinned = adapterFor(homeDir, {
        "builder-a": {
          provider: "codex",
          workDir,
          harnessSessionId: "resumed-session",
          process: seatProcess,
        },
      });
      expect(pinned.locate(seatNamed("builder-a"))?.path).toBe(resumed);
      const stalePin = adapterFor(homeDir, {
        "builder-a": { provider: "codex", workDir, harnessSessionId: "never-written", process: seatProcess },
      });
      expect(stalePin.locate(seatNamed("builder-a"))?.path).toBe(fresh);
    });
  });

  test("a seat with no running process finds no rollout from its workDir alone", () => {
    withHome((homeDir) => {
      const workDir = "/home/m/shared-checkout";
      writeRollout({
        root: codexRoot(homeDir),
        sessionId: "someone",
        cwd: workDir,
        startedAtMs: PROCESS_START_MS,
      });
      const adapter = adapterFor(homeDir, { "builder-a": { provider: "codex", workDir } });
      expect(adapter.locate(seatNamed("builder-a"))).toBeUndefined();
    });
  });
});
