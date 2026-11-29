import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import {
  adapterFor,
  claudeTranscriptPath,
  claudeTurns,
  seatNamed,
  symlinkedWorkDir,
  withHome,
  writeClaudeRecord,
  writeFile,
} from "./_transcript-locator-fixtures.ts";
import { AN_HOUR_MS, PROCESS_START_MS, SECOND_MS } from "./_transcript-moments.ts";
import { slugifyWorkDir } from "./transcript.policy.ts";

/** The process records the session it is in after a /clear this long after it started. */
const CLEARED_AFTER_START_MS = 600_000;

describe("a pinned session id that is not a plain file name", () => {
  test("names no transcript, so nothing outside the harness's folder is read as the seat's", () => {
    withHome((homeDir) => {
      const workDir = "/home/m/shared-checkout";
      // Joined under ~/.claude/projects/<slug>/, three steps up lands in the home folder itself.
      const outside = join(homeDir, "tmp", "x.jsonl");
      writeFile(outside, claudeTurns("[from lead] not the seat's", "a reply from outside"));
      const adapter = adapterFor(homeDir, {
        "claude-seat": { provider: "claude", workDir, harnessSessionId: "../../../tmp/x" },
        "codex-seat": { provider: "codex", workDir, harnessSessionId: "../../../tmp/x" },
      });

      expect(adapter.locate(seatNamed("claude-seat"))).toBeUndefined();
      expect(adapter.locate(seatNamed("codex-seat"))).toBeUndefined();
    });
  });
});

describe("a claude seat with a pinned session follows its live process away from the pin", () => {
  test("its live process's record follows a /clear away from the pin, and the pin answers before the record and after the process", () => {
    withHome((homeDir) => {
      const workDir = "/home/m/shared-checkout";
      const seatProcess = { pid: 4101, startedAtMs: PROCESS_START_MS };
      const live = adapterFor(homeDir, {
        "builder-a": {
          provider: "claude",
          workDir,
          harnessSessionId: "pinned-session",
          process: seatProcess,
        },
      });
      const pinnedPath = claudeTranscriptPath(homeDir, workDir, "pinned-session");
      const clearedPath = claudeTranscriptPath(homeDir, workDir, "after-clear-session");
      writeFile(pinnedPath, claudeTurns("[from lead] before the clear", "pinned reply"));
      writeFile(clearedPath, claudeTurns("[from lead] after the clear", "cleared reply"));

      // Started with --session-id, before the process has written its record.
      expect(live.locate(seatNamed("builder-a"))?.path).toBe(pinnedPath);
      writeClaudeRecord(homeDir, {
        pid: 4101,
        sessionId: "pinned-session",
        cwd: workDir,
        writtenAtMs: PROCESS_START_MS + SECOND_MS,
      });
      expect(live.locate(seatNamed("builder-a"))?.path).toBe(pinnedPath);
      // /clear: the process records the session it is in now.
      writeClaudeRecord(homeDir, {
        pid: 4101,
        sessionId: "after-clear-session",
        cwd: workDir,
        writtenAtMs: PROCESS_START_MS + CLEARED_AFTER_START_MS,
      });
      const located = live.locate(seatNamed("builder-a"));
      expect(located?.path).toBe(clearedPath);
      expect(live.readLatestAssistantText(clearedPath)).toBe("cleared reply");
      const afterClear = live.normalize("[from lead] after the clear");
      expect(
        live.countMatches(clearedPath, {
          fromByte: 0,
          toByte: live.size(clearedPath) ?? 0,
          normalized: afterClear,
        }),
      ).toBe(1);

      const exited = adapterFor(homeDir, {
        "builder-a": { provider: "claude", workDir, harnessSessionId: "pinned-session" },
      });
      expect(exited.locate(seatNamed("builder-a"))?.path).toBe(pinnedPath);
    });
  });
});

describe("a claude seat with a pinned session keeps the pin against a record that is not its process's", () => {
  test("a record that is not its process's, or names another workDir, leaves the pin as the answer", () => {
    withHome((homeDir) => {
      const workDir = "/home/m/shared-checkout";
      const seats = {
        "builder-a": {
          provider: "claude",
          workDir,
          harnessSessionId: "pinned-session",
          process: { pid: 4101, startedAtMs: PROCESS_START_MS },
        },
      } as const;
      const adapter = adapterFor(homeDir, seats);
      const pinnedPath = claudeTranscriptPath(homeDir, workDir, "pinned-session");
      writeClaudeRecord(homeDir, {
        pid: 4101,
        sessionId: "dead-process-session",
        cwd: workDir,
        writtenAtMs: PROCESS_START_MS - AN_HOUR_MS,
      });
      expect(adapter.locate(seatNamed("builder-a"))?.path).toBe(pinnedPath);
      writeClaudeRecord(homeDir, {
        pid: 4101,
        sessionId: "elsewhere-session",
        cwd: "/home/m/other-checkout",
        writtenAtMs: PROCESS_START_MS + SECOND_MS,
      });
      expect(adapter.locate(seatNamed("builder-a"))?.path).toBe(pinnedPath);
    });
  });
});

describe("a claude seat whose workDir is declared through a symlink", () => {
  test("a pinned session sits in the project folder Claude names from the resolved directory", () => {
    withHome((homeDir) => {
      const { realDir, linkDir } = symlinkedWorkDir(homeDir);
      const adapter = adapterFor(homeDir, {
        "builder-a": { provider: "claude", workDir: linkDir, harnessSessionId: "pinned-session" },
      });
      const filed = claudeTranscriptPath(homeDir, realDir, "pinned-session");
      writeFile(filed, claudeTurns("[from lead] through the link", "linked reply"));

      expect(slugifyWorkDir(realDir)).not.toBe(slugifyWorkDir(linkDir));
      expect(adapter.locate(seatNamed("builder-a"))).toEqual({ path: filed });
      expect(adapter.readLatestAssistantText(filed)).toBe("linked reply");
    });
  });

  test("the record of a process that runs in the resolved directory is the seat's", () => {
    withHome((homeDir) => {
      const { realDir, linkDir } = symlinkedWorkDir(homeDir);
      const adapter = adapterFor(homeDir, {
        "builder-a": {
          provider: "claude",
          workDir: `${linkDir}/`,
          process: { pid: 4101, startedAtMs: PROCESS_START_MS },
        },
      });
      // Claude records the directory it runs in with every symlink followed.
      writeClaudeRecord(homeDir, {
        pid: 4101,
        sessionId: "recorded-session",
        cwd: realDir,
        writtenAtMs: PROCESS_START_MS + SECOND_MS,
      });
      expect(adapter.locate(seatNamed("builder-a"))?.path).toBe(
        claudeTranscriptPath(homeDir, realDir, "recorded-session"),
      );
    });
  });
});
