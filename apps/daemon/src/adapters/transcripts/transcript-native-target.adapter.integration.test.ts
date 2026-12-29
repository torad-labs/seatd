import { describe, expect, test } from "bun:test";
import { seatNamed } from "#kernel/_seat-names.ts";
import {
  adapterFor,
  claudeTranscriptPath,
  withHome,
  writeClaudeRecord,
  writeFile,
} from "./_transcript-locator-fixtures.ts";
import { PROCESS_START_MS, SECOND_MS } from "./_transcript-moments.ts";

describe("a native Claude receipt target", () => {
  test("uses the selected nonleader session after a restart rather than the leader's generic locate result", () => {
    withHome((homeDir) => {
      const workDir = "/home/m/shared-checkout";
      const seats = {
        "builder-a": {
          provider: "claude",
          workDir,
          process: { pid: 4101, startedAtMs: PROCESS_START_MS },
        },
      } as const;
      const leaderSession = "leader-session";
      const wrappedSession = "wrapped-session";
      const leaderPath = claudeTranscriptPath(homeDir, workDir, leaderSession);
      const wrappedPath = claudeTranscriptPath(homeDir, workDir, wrappedSession);
      writeFile(leaderPath, "");
      writeFile(wrappedPath, "");
      writeClaudeRecord(homeDir, {
        pid: 4101,
        sessionId: leaderSession,
        cwd: workDir,
        writtenAtMs: PROCESS_START_MS + SECOND_MS,
      });

      expect(adapterFor(homeDir, seats).locate(seatNamed("builder-a"))).toEqual({ path: leaderPath });

      const restarted = adapterFor(homeDir, seats);
      expect(restarted.locate(seatNamed("builder-a"), wrappedSession)).toEqual({ path: wrappedPath });
    });
  });
});
