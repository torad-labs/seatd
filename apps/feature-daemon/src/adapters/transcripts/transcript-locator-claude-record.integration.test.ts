import { describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { join } from "node:path";
import type { SeatName } from "#kernel/seat-name.ts";
import { hostObserver } from "./_process-scope-fixtures.ts";
import {
  claudeTranscriptPath,
  claudeTurns,
  layoutOf,
  seatNamed,
  withHome,
  writeClaudeRecord,
  writeFile,
} from "./_transcript-locator-fixtures.ts";
import { PROCESS_START_MS, SECOND_MS } from "./_transcript-moments.ts";
import { createSeatReadingWork } from "./seat-reading.adapter.ts";
import { createTranscriptAdapter } from "./transcript.adapter.ts";
import type { SeatProcess } from "./transcript-locator.adapter.ts";

/*
 * The session a Claude seat's process runs is the one Claude Code's own record for its pid names. What its launch
 * resumed is only a guess, for the moments before that record exists: Claude Code can leave the session a launch
 * resumed for a new one as it starts, as Desktop did with the President's conversation on November 21, 2026, launched
 * with --resume=cfb182dd while Claude Code ran e2955dba. Once the record has named a session, the guess never answers
 * for that process again, not when the record cannot be read for a moment and not after the process is gone.
 */

const SEAT: SeatName = seatNamed("assistant-dev-claude-pipe");
const WORK_DIR = "/home/m/assistant";
/** The session the launch resumed, with `--resume=A`: the row the daemon reads from the launch names it. */
const RESUMED = "cfb182dd-0000-4000-8000-000000000001";
/** The session Claude Code runs, which only its own record names. */
const RUNNING = "e2955dba-0000-4000-8000-000000000002";
/** A session the seat is declared with again after its process is gone. */
const REDECLARED = "0dd5e551-0000-4000-8000-000000000003";
const FIRST: SeatProcess = { pid: 4101, startedAtMs: PROCESS_START_MS };
const NEXT: SeatProcess = { pid: 4202, startedAtMs: PROCESS_START_MS + 60 * SECOND_MS };

/** The seat as the daemon knows it: what its launch resumed, and the process running now, which a test changes. */
interface SeatNow {
  harnessSessionId: string;
  process: SeatProcess | undefined;
}

interface Rig {
  readonly seat: SeatNow;
  readonly transcripts: ReturnType<typeof createTranscriptAdapter>;
  /** The newest assistant text status reads for the seat, over the seat as the daemon knows it now. */
  statusReply(): string | undefined;
  readonly recorded: string[];
  readonly resumedPath: string;
  readonly runningPath: string;
}

function recordPathOf(homeDir: string, process: SeatProcess): string {
  return join(homeDir, ".claude", "sessions", `${process.pid}.json`);
}

/** Claude Code's record of the process, written a second after it started, naming `sessionId`. */
function recordFor(homeDir: string, process: SeatProcess, sessionId: string): void {
  writeClaudeRecord(homeDir, {
    pid: process.pid,
    sessionId,
    cwd: WORK_DIR,
    startedAt: process.startedAtMs + SECOND_MS,
    writtenAtMs: process.startedAtMs + SECOND_MS,
  });
}

/** The daemon's transcript lookup and status's seat reader over the one seat, and both sessions' transcripts. */
function rigged(homeDir: string): Rig {
  const seat: SeatNow = { harnessSessionId: RESUMED, process: FIRST };
  const declaration = (): { provider: string; workDir: string; harnessSessionId: string } => ({
    provider: "claude",
    workDir: WORK_DIR,
    harnessSessionId: seat.harnessSessionId,
  });
  const recorded: string[] = [];
  const transcripts = createTranscriptAdapter({
    processObserver: hostObserver(),
    homeDir,
    layoutOf,
    getDeclaration: () => declaration(),
    getProcess: () => seat.process,
    recordRunningSession: (_seat: SeatName, sessionId: string): void => {
      recorded.push(sessionId);
    },
  });
  const status = createSeatReadingWork({
    homeDir,
    observer: hostObserver(),
    recordRunningSession: (): void => undefined,
  });
  const statusReply = (): string | undefined => {
    status.takeTable({
      seats: {
        [SEAT]: {
          declaration: declaration(),
          launchEnv: undefined,
          process: seat.process,
          binding: undefined,
        },
      },
      seatProcesses: [],
      layouts: { claude: layoutOf("claude") ?? null },
    });
    return status.transcript(SEAT, { hasAssistant: true }).assistant;
  };
  const resumedPath = claudeTranscriptPath(homeDir, WORK_DIR, RESUMED);
  const runningPath = claudeTranscriptPath(homeDir, WORK_DIR, RUNNING);
  writeFile(resumedPath, claudeTurns("earlier", "the resumed session's last reply"));
  writeFile(runningPath, claudeTurns("now", "the running session's reply"));
  writeFile(
    claudeTranscriptPath(homeDir, WORK_DIR, REDECLARED),
    claudeTurns("later", "the redeclared reply"),
  );
  return { seat, transcripts, statusReply, recorded, resumedPath, runningPath };
}

function withRig(run: (rig: Rig, homeDir: string) => void): void {
  withHome((homeDir) => {
    run(rigged(homeDir), homeDir);
  });
}

describe("a Claude seat whose launch resumed one session while its record names another", () => {
  test("goes by the launch until its record exists, then by the record, in its transcript and its status", () => {
    withRig((rig, homeDir) => {
      expect(rig.transcripts.locate(SEAT)).toEqual({ path: rig.resumedPath });
      expect(rig.statusReply()).toBe("the resumed session's last reply");

      recordFor(homeDir, FIRST, RUNNING);
      expect(rig.transcripts.locate(SEAT)).toEqual({ path: rig.runningPath });
      expect(rig.statusReply()).toBe("the running session's reply");
    });
  });

  test("hands the session its record names on to be recorded, so the seat's stored session follows it", () => {
    withRig((rig, homeDir) => {
      recordFor(homeDir, FIRST, RUNNING);
      rig.transcripts.locate(SEAT);
      expect(rig.recorded).toContain(RUNNING);
      expect(rig.recorded).not.toContain(RESUMED);
    });
  });

  test("once its record has named a session, a record that cannot be read never brings the launch's back", () => {
    withRig((rig, homeDir) => {
      recordFor(homeDir, FIRST, RUNNING);
      expect(rig.transcripts.locate(SEAT)).toEqual({ path: rig.runningPath });
      expect(rig.statusReply()).toBe("the running session's reply");
      // Claude Code rewrites its record in place, and a look can land on it half written.
      writeFile(recordPathOf(homeDir, FIRST), "{");
      expect(rig.transcripts.locate(SEAT)).toEqual({ path: rig.runningPath });
      expect(rig.statusReply()).toBe("the running session's reply");
      rmSync(recordPathOf(homeDir, FIRST));
      expect(rig.transcripts.locate(SEAT)).toEqual({ path: rig.runningPath });
    });
  });

  test("once its process is gone, the session its record last named outlives it, until the seat is declared anew", () => {
    withRig((rig, homeDir) => {
      recordFor(homeDir, FIRST, RUNNING);
      rig.transcripts.locate(SEAT);
      rmSync(recordPathOf(homeDir, FIRST));
      rig.seat.process = undefined;
      expect(rig.transcripts.locate(SEAT)).toEqual({ path: rig.runningPath });

      rig.seat.harnessSessionId = REDECLARED;
      expect(rig.transcripts.locate(SEAT)).toEqual({
        path: claudeTranscriptPath(homeDir, WORK_DIR, REDECLARED),
      });
    });
  });

  test("a new process of the seat goes by its own launch until its own record exists", () => {
    withRig((rig, homeDir) => {
      recordFor(homeDir, FIRST, RUNNING);
      rig.transcripts.locate(SEAT);
      rig.seat.process = NEXT;
      expect(rig.transcripts.locate(SEAT)).toEqual({ path: rig.resumedPath });
      recordFor(homeDir, NEXT, REDECLARED);
      expect(rig.transcripts.locate(SEAT)).toEqual({
        path: claudeTranscriptPath(homeDir, WORK_DIR, REDECLARED),
      });
    });
  });
});
