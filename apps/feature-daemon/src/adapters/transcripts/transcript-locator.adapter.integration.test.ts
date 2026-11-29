import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { hostObserver } from "./_process-scope-fixtures.ts";
import {
  adapterFor,
  claudeTranscriptPath,
  claudeTurns,
  layoutOf,
  seatNamed,
  setModifiedAt,
  withHome,
  writeClaudeRecord,
  writeFile,
} from "./_transcript-locator-fixtures.ts";
import { AN_HOUR_MS, PROCESS_START_MS, SECOND_MS } from "./_transcript-moments.ts";
import { createTranscriptAdapter } from "./transcript.adapter.ts";

/** The second seat's process starts this long after the first's, and each Claude process records its session shortly after starting. */
const SECOND_SEAT_STARTS_AFTER_MS = 30_000;
const SECOND_SEAT_STARTS_AT_MS: number = PROCESS_START_MS + SECOND_SEAT_STARTS_AFTER_MS;
const SESSION_BEGUN_AFTER_START_MS = 400;
/** The process records a new session this long after it started, as after a /clear. */
const CLEARED_AFTER_START_MS = 90_000;

describe("a claude seat with no pinned session finds the session its own process records", () => {
  test("two seats in one workDir each locate the session their own process records", () => {
    withHome((homeDir) => {
      const workDir = "/home/m/shared-checkout";
      const seats = {
        "builder-a": { provider: "claude", workDir, process: { pid: 4101, startedAtMs: PROCESS_START_MS } },
        "builder-b": {
          provider: "claude",
          workDir,
          process: { pid: 4102, startedAtMs: SECOND_SEAT_STARTS_AT_MS },
        },
      } as const;
      const ownA = claudeTranscriptPath(homeDir, workDir, "aaaaaaaa-0000-4000-8000-000000000001");
      const ownB = claudeTranscriptPath(homeDir, workDir, "bbbbbbbb-0000-4000-8000-000000000002");
      writeFile(ownA, claudeTurns("[from lead] task for a", "a's reply"));
      writeFile(ownB, claudeTurns("[from lead] task for b", "b's reply"));
      writeClaudeRecord(homeDir, {
        pid: 4101,
        sessionId: "aaaaaaaa-0000-4000-8000-000000000001",
        cwd: workDir,
        startedAt: PROCESS_START_MS + SESSION_BEGUN_AFTER_START_MS,
        writtenAtMs: PROCESS_START_MS + SECOND_MS,
      });
      writeClaudeRecord(homeDir, {
        pid: 4102,
        sessionId: "bbbbbbbb-0000-4000-8000-000000000002",
        cwd: workDir,
        startedAt: SECOND_SEAT_STARTS_AT_MS + SESSION_BEGUN_AFTER_START_MS,
        writtenAtMs: SECOND_SEAT_STARTS_AT_MS + SECOND_MS,
      });
      const adapter = adapterFor(homeDir, seats);

      const locatedA = adapter.locate(seatNamed("builder-a"));
      const locatedB = adapter.locate(seatNamed("builder-b"));
      expect(locatedA).toEqual({ path: ownA });
      expect(locatedB).toEqual({ path: ownB });
      expect(adapter.readLatestAssistantText(ownA)).toBe("a's reply");
      const forA = adapter.normalize("[from lead] task for a");
      expect(
        adapter.countMatches(ownA, { fromByte: 0, toByte: adapter.size(ownA) ?? 0, normalized: forA }),
      ).toBe(1);
      expect(
        adapter.countMatches(ownB, { fromByte: 0, toByte: adapter.size(ownB) ?? 0, normalized: forA }),
      ).toBe(0);
    });
  });
});

describe("a claude seat with no pinned session follows the record of its process", () => {
  test("the transcript follows the session the process records now, as after a /clear", () => {
    withHome((homeDir) => {
      const workDir = "/home/m/shared-checkout";
      const seats = {
        "builder-a": { provider: "claude", workDir, process: { pid: 4101, startedAtMs: PROCESS_START_MS } },
      } as const;
      const adapter = adapterFor(homeDir, seats);
      writeClaudeRecord(homeDir, {
        pid: 4101,
        sessionId: "first-session",
        cwd: workDir,
        writtenAtMs: PROCESS_START_MS + SECOND_MS,
      });
      expect(adapter.locate(seatNamed("builder-a"))?.path).toBe(
        claudeTranscriptPath(homeDir, workDir, "first-session"),
      );
      writeClaudeRecord(homeDir, {
        pid: 4101,
        sessionId: "second-session",
        cwd: workDir,
        writtenAtMs: PROCESS_START_MS + CLEARED_AFTER_START_MS,
      });
      expect(adapter.locate(seatNamed("builder-a"))?.path).toBe(
        claudeTranscriptPath(homeDir, workDir, "second-session"),
      );
    });
  });

  test("a record whose cwd is another workDir is not the seat's", () => {
    withHome((homeDir) => {
      const seats = {
        "builder-a": {
          provider: "claude",
          workDir: "/home/m/shared-checkout",
          process: { pid: 4101, startedAtMs: PROCESS_START_MS },
        },
      } as const;
      writeClaudeRecord(homeDir, {
        pid: 4101,
        sessionId: "elsewhere",
        cwd: "/home/m/other-checkout",
        writtenAtMs: PROCESS_START_MS + SECOND_MS,
      });
      expect(adapterFor(homeDir, seats).locate(seatNamed("builder-a"))).toBeUndefined();
    });
  });
});

describe("a claude seat with no pinned session reads a record by its workDir and its process", () => {
  test("a trailing slash on the workDir names the same folder, and the transcript sits where Claude files it", () => {
    withHome((homeDir) => {
      const seats = {
        "builder-a": {
          provider: "claude",
          workDir: "/home/m/shared-checkout/",
          process: { pid: 4101, startedAtMs: PROCESS_START_MS },
        },
      } as const;
      writeClaudeRecord(homeDir, {
        pid: 4101,
        sessionId: "same-dir",
        cwd: "/home/m/shared-checkout",
        writtenAtMs: PROCESS_START_MS + SECOND_MS,
      });
      expect(adapterFor(homeDir, seats).locate(seatNamed("builder-a"))?.path).toBe(
        claudeTranscriptPath(homeDir, "/home/m/shared-checkout", "same-dir"),
      );
    });
  });

  test("a record an earlier process with the same pid left behind is not taken", () => {
    withHome((homeDir) => {
      const workDir = "/home/m/shared-checkout";
      const seats = {
        "builder-a": { provider: "claude", workDir, process: { pid: 4101, startedAtMs: PROCESS_START_MS } },
      } as const;
      const adapter = adapterFor(homeDir, seats);
      // Written an hour before this process started.
      writeClaudeRecord(homeDir, {
        pid: 4101,
        sessionId: "dead-process-session",
        cwd: workDir,
        writtenAtMs: PROCESS_START_MS - AN_HOUR_MS,
      });
      expect(adapter.locate(seatNamed("builder-a"))).toBeUndefined();
      // Rewritten since, but still saying its session began before this process did.
      writeClaudeRecord(homeDir, {
        pid: 4101,
        sessionId: "dead-process-session",
        cwd: workDir,
        startedAt: PROCESS_START_MS - AN_HOUR_MS,
        writtenAtMs: PROCESS_START_MS + SECOND_MS,
      });
      expect(adapter.locate(seatNamed("builder-a"))).toBeUndefined();
    });
  });
});

describe("a claude seat with no pinned session has no transcript without a record of its process", () => {
  test("a record for another pid, or one naming a session that is not a plain file name, is not taken", () => {
    withHome((homeDir) => {
      const workDir = "/home/m/shared-checkout";
      const seats = {
        "builder-a": { provider: "claude", workDir, process: { pid: 4101, startedAtMs: PROCESS_START_MS } },
      } as const;
      const adapter = adapterFor(homeDir, seats);
      const path = join(homeDir, ".claude", "sessions", "4101.json");
      writeFile(path, JSON.stringify({ pid: 9999, sessionId: "someone-else", cwd: workDir }));
      setModifiedAt(path, PROCESS_START_MS + SECOND_MS);
      expect(adapter.locate(seatNamed("builder-a"))).toBeUndefined();
      writeFile(path, JSON.stringify({ pid: 4101, sessionId: "../../escape", cwd: workDir }));
      setModifiedAt(path, PROCESS_START_MS + SECOND_MS);
      expect(adapter.locate(seatNamed("builder-a"))).toBeUndefined();
      writeFile(path, "{ not json");
      setModifiedAt(path, PROCESS_START_MS + SECOND_MS);
      expect(adapter.locate(seatNamed("builder-a"))).toBeUndefined();
    });
  });

  test("a seat with no running process, or whose process cannot be read, has no transcript to find", () => {
    withHome((homeDir) => {
      const workDir = "/home/m/shared-checkout";
      writeClaudeRecord(homeDir, {
        pid: 4101,
        sessionId: "live-session",
        cwd: workDir,
        writtenAtMs: PROCESS_START_MS + SECOND_MS,
      });
      const exited = adapterFor(homeDir, { "builder-a": { provider: "claude", workDir } });
      expect(exited.locate(seatNamed("builder-a"))).toBeUndefined();
      const unreadable = createTranscriptAdapter({
        processObserver: hostObserver(),
        homeDir,
        layoutOf,
        getDeclaration: () => ({ provider: "claude", workDir }),
        getProcess: () => {
          throw new Error("episodes unavailable");
        },
      });
      expect(unreadable.locate(seatNamed("builder-a"))).toBeUndefined();
    });
  });
});
