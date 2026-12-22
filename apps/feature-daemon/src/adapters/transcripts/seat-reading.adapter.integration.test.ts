import { describe, expect, test } from "bun:test";
import { appendFileSync } from "node:fs";
import type { ActivityRecordRules } from "#kernel/activity-record.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import { hostObserver } from "./_process-scope-fixtures.ts";
import {
  claudeTranscriptPath,
  claudeTurns,
  jsonLines,
  layoutOf,
  seatNamed,
  withHome,
  writeClaudeRecord,
  writeFile,
} from "./_transcript-locator-fixtures.ts";
import { PROCESS_START_MS, SECOND_MS } from "./_transcript-moments.ts";
import type { TranscriptModelAsk } from "./seat-reader.types.ts";
import { createSeatReadingWork, type SeatReadingWork } from "./seat-reading.adapter.ts";
import type { SeatProcess } from "./transcript-locator.adapter.ts";

/*
 * What a seat's reader answers when status asks it for a seat's transcript (`SeatReadingWork.transcript`): the newest
 * lifecycle record when it is asked for the turn, the newest assistant text when it is asked for that, and nothing
 * when it is asked for neither, which finds no transcript and so names no session to the daemon.
 */

const SEAT: SeatName = seatNamed("assistant-dev-claude");
const WORK_DIR = "/home/m/assistant";
/** The session the launch resumed, which the process's own record then leaves for another. */
const RESUMED = "cfb182dd-0000-4000-8000-000000000001";
/** The session Claude Code runs, which only its own record names. */
const SESSION = "e2955dba-0000-4000-8000-000000000002";
const PROCESS: SeatProcess = { pid: 4101, startedAtMs: PROCESS_START_MS };
const IDLE_AT = "2026-10-16T12:00:05.000Z";
const TOOL_AT = "2026-10-16T12:00:09.000Z";
const RETRY_AT = "2026-10-16T12:00:30.000Z";
/** Claude Code's profile's rules for its model's output (`status.transcript` in default-profiles.json). */
const CLAUDE_MODEL: TranscriptModelAsk = {
  timestamp: "timestamp",
  model: {
    since: [
      { isProgress: false, match: { type: "assistant", isApiErrorMessage: true } },
      { isProgress: true, match: { type: "assistant" } },
      { isProgress: true, match: { type: "user" } },
    ],
    tools: {
      started: [
        { match: { type: "assistant" }, each: "message.content", where: { type: "tool_use" }, field: "id" },
      ],
      ended: [
        {
          match: { type: "user" },
          each: "message.content",
          where: { type: "tool_result" },
          field: "tool_use_id",
        },
      ],
    },
  },
};
const TURN_RULES: ActivityRecordRules = {
  timestamp: "timestamp",
  rules: [
    { state: "working", match: { type: "user" } },
    { state: "idle", match: { type: "assistant" } },
  ],
};

interface Rig {
  readonly reading: SeatReadingWork;
  /** The sessions the reader told the daemon its seat's process runs, in order. */
  readonly recorded: string[];
}

/** A Claude seat launched resuming one session whose process's record names `SESSION`, which holds one turn. */
function rigged(homeDir: string): Rig {
  const recorded: string[] = [];
  const reading = createSeatReadingWork({
    homeDir,
    observer: hostObserver(),
    recordRunningSession: (_seat: SeatName, sessionId: string): void => {
      recorded.push(sessionId);
    },
  });
  reading.takeTable({
    seats: {
      [SEAT]: {
        declaration: { provider: "claude", workDir: WORK_DIR, harnessSessionId: RESUMED },
        launchEnv: undefined,
        process: PROCESS,
        binding: undefined,
      },
    },
    seatProcesses: [],
    layouts: { claude: layoutOf("claude") ?? null },
  });
  writeClaudeRecord(homeDir, {
    pid: PROCESS.pid,
    sessionId: SESSION,
    cwd: WORK_DIR,
    startedAt: PROCESS.startedAtMs + SECOND_MS,
    writtenAtMs: PROCESS.startedAtMs + SECOND_MS,
  });
  writeFile(
    claudeTranscriptPath(homeDir, WORK_DIR, SESSION),
    jsonLines([
      { type: "user", timestamp: "2026-10-16T12:00:01.000Z", message: { role: "user", content: "hi" } },
      {
        type: "assistant",
        timestamp: IDLE_AT,
        message: { role: "assistant", content: [{ type: "text", text: "done" }] },
      },
    ]),
  );
  return { reading, recorded };
}

describe("a seat's reader asked for its transcript", () => {
  test("answers the newest lifecycle record of its transcript when asked for the turn alone", () => {
    withHome((homeDir) => {
      const { reading } = rigged(homeDir);

      const evidence = reading.transcript(SEAT, { turn: TURN_RULES, hasAssistant: false });

      expect(evidence).toEqual({
        turn: { state: "idle", at: Date.parse(IDLE_AT) },
        program: undefined,
        assistant: undefined,
      });
    });
  });

  test("a combined reading follows a changed process record and its new transcript on the next order", () => {
    withHome((homeDir) => {
      const { reading } = rigged(homeDir);
      const record: ActivityRecordRules = {
        timestamp: "startedAt",
        rules: [{ state: "working", match: { sessionId: SESSION } }],
      };
      const ask = { record, hasAssistant: true };
      expect(reading.transcript(SEAT, ask)).toMatchObject({
        program: { state: "working", at: PROCESS.startedAtMs + SECOND_MS },
        assistant: "done",
      });
      writeClaudeRecord(homeDir, {
        pid: PROCESS.pid,
        sessionId: RESUMED,
        cwd: WORK_DIR,
        startedAt: PROCESS.startedAtMs + SECOND_MS,
        writtenAtMs: PROCESS.startedAtMs + SECOND_MS,
      });
      writeFile(claudeTranscriptPath(homeDir, WORK_DIR, RESUMED), claudeTurns("next", "new answer"));
      expect(reading.transcript(SEAT, ask)).toMatchObject({ program: undefined, assistant: "new answer" });
    });
  });

  test("answers nothing, and names no session to the daemon, when asked for neither the turn nor the assistant's text", () => {
    withHome((homeDir) => {
      const { reading, recorded } = rigged(homeDir);

      const evidence = reading.transcript(SEAT, { hasAssistant: false });

      expect(evidence).toEqual({ turn: undefined, program: undefined, assistant: undefined });
      expect(recorded).toEqual([]);
      // The same reader names the session once it is asked for the transcript's text.
      expect(reading.transcript(SEAT, { hasAssistant: true }).assistant).toBe("done");
      expect(recorded).toContain(SESSION);
    });
  });

  test("answers when the model last wrote and who its turn waits on, read again once the transcript grows", () => {
    withHome((homeDir) => {
      const { reading } = rigged(homeDir);
      const path = claudeTranscriptPath(homeDir, WORK_DIR, SESSION);
      const model = CLAUDE_MODEL;

      expect(reading.transcript(SEAT, { hasAssistant: false, model }).model).toEqual({
        since: Date.parse(IDLE_AT),
        waitingOn: "model",
        openTools: 0,
      });
      appendFileSync(
        path,
        `${JSON.stringify({ type: "assistant", timestamp: TOOL_AT, message: { content: [{ type: "tool_use", id: "t1" }] } })}\n`,
      );
      expect(reading.transcript(SEAT, { hasAssistant: false, model }).model).toEqual({
        since: Date.parse(TOOL_AT),
        waitingOn: "tool",
        openTools: 1,
      });
      // The program's own record of a retried request grows the file and moves nothing.
      appendFileSync(
        path,
        `${JSON.stringify({ type: "system", subtype: "api_error", timestamp: RETRY_AT })}\n`,
      );
      expect(reading.transcript(SEAT, { hasAssistant: false, model }).model).toMatchObject({
        since: Date.parse(TOOL_AT),
      });
    });
  });
});
