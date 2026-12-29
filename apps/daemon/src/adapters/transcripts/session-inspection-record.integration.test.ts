import { expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { SessionInspection } from "@seatd/protocol/verb-session-identity";
import { seatNamed } from "#kernel/_seat-names.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import { hostObserver } from "./_process-scope-fixtures.ts";
import {
  adapterFor,
  claudeTranscriptPath,
  claudeTurns,
  layoutOf,
  withAsyncHome,
  writeClaudeRecord,
  writeFile,
} from "./_transcript-locator-fixtures.ts";
import { holdRollouts } from "./_transcript-rollouts.ts";
import { createTranscriptAdapter } from "./transcript.adapter.ts";
import type { SeatProcess } from "./transcript-locator.adapter.ts";

/*
 * Inspection's evidence order: the seat's open writable transcripts prove writing, and answer first. When a busy
 * Claude seat's descriptor scan sees nothing, the record its own process keeps names the conversation it runs now,
 * which is not the session its launch resumed: a forked Desktop conversation resumes a conversation under a new id,
 * so the launch's pin goes stale while the same process runs.
 */

const SEAT: SeatName = seatNamed("busy-claude-pipe");
/** The session the launch resumed, which the declaration still stores. */
const LAUNCHED = "11111111-0000-4000-8000-000000000001";
/** The session the process's own record names, which only the record can tell inspection. */
const RUNNING = "22222222-0000-4000-8000-000000000002";
/** How long a settling writer may make a fresh scan unknown before the test takes its latest answer. */
const SETTLE_DEADLINE_MS = 3000;
/** How long to wait between fresh scans while the test's writer settles. */
const SETTLE_PAUSE_MS = 10;

/** A seat over the one real writer process, whose open transcripts and record each test decides. */
function adapterOver(options: {
  readonly homeDir: string;
  readonly workDir: string;
  readonly process: SeatProcess;
}): ReturnType<typeof createTranscriptAdapter> {
  return createTranscriptAdapter({
    processObserver: hostObserver(),
    homeDir: options.homeDir,
    getDeclaration: () => ({
      provider: "claude",
      workDir: options.workDir,
      harnessSessionId: LAUNCHED,
    }),
    layoutOf,
    getProcess: () => options.process,
  });
}

/** A fresh scan can land while the test's writer settles; wait for an answer that is no longer unknown. */
async function settledInspect(
  adapter: ReturnType<typeof createTranscriptAdapter>,
): Promise<SessionInspection> {
  const deadline = Date.now() + SETTLE_DEADLINE_MS;
  let inspected = adapter.inspectSession(SEAT);
  while (inspected.state === "unknown" && Date.now() < deadline) {
    await Bun.sleep(SETTLE_PAUSE_MS);
    inspected = adapter.inspectSession(SEAT);
  }
  return inspected;
}

function workDirOf(homeDir: string): string {
  const workDir = join(homeDir, "project");
  mkdirSync(workDir, { recursive: true });
  return workDir;
}

test("a busy process without an open file needs both its own record and the named transcript", async () => {
  await withAsyncHome(async (homeDir) => {
    const workDir = workDirOf(homeDir);
    await using writer = await holdRollouts([]);
    const adapter = adapterOver({ homeDir, workDir, process: writer.process });
    // The same complete descriptor scan, but a day-folder layout has no process record to consult.
    const days = adapterFor(homeDir, { [SEAT]: { provider: "codex", workDir, process: writer.process } });
    expect(await settledInspect(days)).toMatchObject({
      state: "none",
      sessionId: null,
      candidates: [],
      reason: "no writable session file was observed",
    });
    const absent = await settledInspect(adapter);
    expect(absent.state).toBe("none");
    expect(absent.sessionId).toBeNull();
    expect(absent.reason).toContain(`pid ${writer.process.pid}`);
    expect(absent.reason).toContain("no session record named a session");

    writeClaudeRecord(homeDir, {
      pid: writer.process.pid,
      sessionId: RUNNING,
      cwd: workDir,
      writtenAtMs: Date.now(),
    });
    const pending = await settledInspect(adapter);
    expect(pending.state).toBe("none");
    expect(pending.sessionId).toBeNull();
    expect(pending.reason).toContain(`pid ${writer.process.pid}`);
    expect(pending.reason).toContain("no transcript under the home");

    writeFile(claudeTranscriptPath(homeDir, workDir, RUNNING), claudeTurns("task", "reply"));
    const inspected = await settledInspect(adapter);
    expect(inspected.state).toBe("known");
    expect(inspected.sessionId).toBe(RUNNING);
    expect(inspected.reason).toBe("the session its process's record names");
    expect(inspected.candidates).toEqual([]);
  });
});

test("a seat with an open writable transcript answers from it, not from its record", async () => {
  await withAsyncHome(async (homeDir) => {
    const workDir = workDirOf(homeDir);
    const openPath = claudeTranscriptPath(homeDir, workDir, RUNNING);
    writeFile(openPath, claudeTurns("task", "reply"));
    await using writer = await holdRollouts([openPath]);
    writeClaudeRecord(homeDir, {
      pid: writer.process.pid,
      sessionId: LAUNCHED,
      cwd: workDir,
      writtenAtMs: Date.now(),
    });
    writeFile(claudeTranscriptPath(homeDir, workDir, LAUNCHED), claudeTurns("old", "old reply"));
    const inspected = await settledInspect(adapterOver({ homeDir, workDir, process: writer.process }));
    expect(inspected.state).toBe("known");
    expect(inspected.sessionId).toBe(RUNNING);
    expect(inspected.reason).toBe("exclusive writable session file");
    expect(inspected.candidates.map((candidate) => candidate.sessionId)).toEqual([RUNNING]);
  });
});
