import { describe, expect, test } from "bun:test";
import type { SeatName } from "#kernel/seat-name.ts";
import { hostObserver, processScopeFixture } from "./_process-scope-fixtures.ts";
import {
  adapterFor,
  layoutOf,
  placeOf,
  seatNamed,
  type TranscriptAdapter,
  withAsyncHome,
  withHome,
} from "./_transcript-locator-fixtures.ts";
import { LONE_ROLLOUT_BEGUN_MS, PROCESS_START_MS, SECOND_MS } from "./_transcript-moments.ts";
import { codexRoot, holdRollouts, writeRollout } from "./_transcript-rollouts.ts";
import { createTranscriptAdapter } from "./transcript.adapter.ts";
import type { SeatProcess } from "./transcript-locator.adapter.ts";

/** One of two seats' rollouts is begun this long after the first seat's process started, before the second's does. */
const CLAIMED_ROLLOUT_BEGUN_MS = 600;
const UNKNOWN_FLAG_FORMS: readonly (readonly string[])[] = [
  ["--future-switch"],
  ["--future-value", "01a13432-bddb-7501-9a6b-1221e5206dcc"],
  ["--future-value=01a13432-bddb-7501-9a6b-1221e5206dcc"],
];

for (const mode of ["fresh", "resumed"]) {
  for (const flags of UNKNOWN_FLAG_FORMS) {
    test(`runtime writer links ${mode} Codex with ${JSON.stringify(flags)}`, async () => {
      await withAsyncHome(async (homeDir) => {
        const workDir = "/work/shared";
        const sessionId = "01a13432-bddb-7501-9a6b-1221e5206dcd";
        const args = [...flags];
        if (mode === "resumed") {
          args.unshift("resume");
          args.push(sessionId);
        }
        const startedAtMs = Date.now();
        let createdAtMs = startedAtMs;
        if (mode === "resumed") {
          createdAtMs = PROCESS_START_MS;
        }
        const own = writeRollout({
          root: codexRoot(homeDir),
          sessionId,
          cwd: workDir,
          startedAtMs: createdAtMs,
        });
        const other = writeRollout({
          root: codexRoot(homeDir),
          sessionId: "neighbour",
          cwd: workDir,
          startedAtMs: startedAtMs - SECOND_MS,
        });
        await using writer = await holdRollouts([own], args);
        await using neighbour = await holdRollouts([other]);
        const scope = processScopeFixture([writer.process]);
        const neighbourScope = processScopeFixture([neighbour.process], {
          scope: "seatd-spawn-neighbour.scope",
          membership: scope.membership,
        });
        const ownProcess = { ...writer.process, scope: scope.scope };
        const recorded: string[] = [];
        const adapter = adapterFor(
          homeDir,
          {
            "builder-a": { provider: "codex", workDir, process: ownProcess },
            "builder-b": {
              provider: "codex",
              workDir,
              process: { ...neighbour.process, scope: neighbourScope.scope },
            },
          },
          { recordsInto: recorded, processObserver: scope.observer },
        );
        expect(writer.args).toEqual(args);
        expect(adapter.locate(seatNamed("builder-a"))?.path).toBe(own);
        expect(adapter.locate(seatNamed("builder-b"))?.path).toBe(other);
        expect(adapter.runningSession(seatNamed("builder-a"))).toEqual({
          sessionId,
          process: ownProcess,
        });
        expect(recorded).toContain(`builder-a:${sessionId}`);
      });
    });
  }
}

/** What the daemon would keep of one codex seat: the session recorded on its declaration, and whether its process runs. */
interface RecordingState {
  recorded: string | undefined;
  isRunning: boolean;
}

interface RecordingSeat {
  readonly seat: SeatName;
  readonly state: RecordingState;
  readonly adapter: TranscriptAdapter;
}

/**
 * One codex seat over a declaration the daemon would keep: what the lookup hands on to record is
 * stored, and the next look reads it back, as the daemon root wires the declarations service in.
 */
function recordingSeat(homeDir: string, workDir: string): RecordingSeat {
  const seat = seatNamed("builder-a");
  const state: RecordingState = { recorded: undefined, isRunning: true };
  const seatProcess: SeatProcess = { pid: 5101, startedAtMs: PROCESS_START_MS };
  const adapter = createTranscriptAdapter({
    processObserver: hostObserver(),
    homeDir,
    layoutOf,
    getDeclaration: () => {
      const declaration: { provider: string; workDir: string; harnessSessionId?: string } = {
        provider: "codex",
        workDir,
      };
      if (state.recorded !== undefined) {
        declaration.harnessSessionId = state.recorded;
      }
      return declaration;
    },
    getProcess: (): SeatProcess | undefined => {
      if (state.isRunning) {
        return seatProcess;
      }
      return undefined;
    },
    listSeatProcesses: () => [
      { seat, process: seatProcess, place: placeOf("codex", workDir), isRunning: state.isRunning },
    ],
    recordRunningSession: (_seat: SeatName, sessionId: string): void => {
      state.recorded = sessionId;
    },
  });
  return { seat, state, adapter };
}

describe("the session of a codex seat's own rollout is recorded on its declaration, as the process finds it", () => {
  test("the rollout the seat alone finds from its process names its session, which then pins it after the process is gone", () => {
    withHome((homeDir) => {
      const workDir = "/home/m/shared-checkout";
      const sessionId = "01a13432-bddb-7501-9a6b-1221e5206dce";
      const own = writeRollout({
        root: codexRoot(homeDir),
        sessionId,
        cwd: workDir,
        startedAtMs: PROCESS_START_MS + LONE_ROLLOUT_BEGUN_MS,
      });
      const { seat, state, adapter } = recordingSeat(homeDir, workDir);

      expect(adapter.locate(seat)?.path).toBe(own);
      expect(state.recorded).toBe(sessionId);
      // Pinned now, the session is named by its id, with no process start behind the answer.
      expect(adapter.runningSession(seat)).toEqual({ sessionId, process: undefined });

      state.isRunning = false;
      expect(adapter.locate(seat)?.path).toBe(own);
    });
  });

  test("restart's question finds and records the session before any status or delivery has looked, with the process whose start found it", () => {
    withHome((homeDir) => {
      const workDir = "/home/m/shared-checkout";
      writeRollout({
        root: codexRoot(homeDir),
        sessionId: "seat-session",
        cwd: workDir,
        startedAtMs: PROCESS_START_MS + LONE_ROLLOUT_BEGUN_MS,
      });
      const { seat, state, adapter } = recordingSeat(homeDir, workDir);

      expect(adapter.runningSession(seat)).toEqual({
        sessionId: "seat-session",
        process: { pid: 5101, startedAtMs: PROCESS_START_MS },
      });
      expect(state.recorded).toBe("seat-session");
    });
  });
});

describe("a codex rollout that names no session records nothing", () => {
  test("a rollout two live seats would claim names no session, and none is recorded", () => {
    withHome((homeDir) => {
      const workDir = "/home/m/shared-checkout";
      const recorded: string[] = [];
      writeRollout({
        root: codexRoot(homeDir),
        sessionId: "first-written",
        cwd: workDir,
        startedAtMs: PROCESS_START_MS + CLAIMED_ROLLOUT_BEGUN_MS,
      });
      const adapter = adapterFor(
        homeDir,
        {
          "builder-a": { provider: "codex", workDir, process: { pid: 5101, startedAtMs: PROCESS_START_MS } },
          "builder-b": {
            provider: "codex",
            workDir,
            process: { pid: 5102, startedAtMs: PROCESS_START_MS + SECOND_MS },
          },
        },
        { recordsInto: recorded },
      );

      expect(adapter.runningSession(seatNamed("builder-a"))).toBeUndefined();
      expect(adapter.runningSession(seatNamed("builder-b"))).toBeUndefined();
      expect(adapter.locate(seatNamed("builder-a"))).toBeUndefined();
      expect(recorded).toEqual([]);
    });
  });

  test("a rollout whose session_meta names no plain file-name id is still the seat's transcript, and records nothing", () => {
    withHome((homeDir) => {
      const workDir = "/home/m/shared-checkout";
      const own = writeRollout({
        root: codexRoot(homeDir),
        sessionId: "on-disk-name",
        metaId: "../escape",
        cwd: workDir,
        startedAtMs: PROCESS_START_MS + LONE_ROLLOUT_BEGUN_MS,
      });
      const { seat, state, adapter } = recordingSeat(homeDir, workDir);

      expect(adapter.locate(seat)?.path).toBe(own);
      expect(state.recorded).toBeUndefined();
      expect(adapter.runningSession(seat)).toBeUndefined();
    });
  });
});

describe("a seat's session is recorded only when the recorder can take it", () => {
  test("a recorder that fails costs the lookup nothing", () => {
    withHome((homeDir) => {
      const workDir = "/home/m/shared-checkout";
      const own = writeRollout({
        root: codexRoot(homeDir),
        sessionId: "seat-session",
        cwd: workDir,
        startedAtMs: PROCESS_START_MS + LONE_ROLLOUT_BEGUN_MS,
      });
      const adapter = createTranscriptAdapter({
        processObserver: hostObserver(),
        homeDir,
        layoutOf,
        getDeclaration: () => ({ provider: "codex", workDir }),
        getProcess: () => ({ pid: 5101, startedAtMs: PROCESS_START_MS }),
        recordRunningSession: () => {
          throw new Error("database is closed");
        },
      });

      expect(adapter.locate(seatNamed("builder-a"))?.path).toBe(own);
      expect(adapter.runningSession(seatNamed("builder-a"))?.sessionId).toBe("seat-session");
    });
  });

  test("a seat that is not codex runs no codex session", () => {
    withHome((homeDir) => {
      const adapter = adapterFor(homeDir, {
        "builder-a": {
          provider: "claude",
          workDir: "/home/m/shared-checkout",
          harnessSessionId: "pinned-session",
          process: { pid: 4101, startedAtMs: PROCESS_START_MS },
        },
      });
      expect(adapter.runningSession(seatNamed("builder-a"))).toBeUndefined();
    });
  });
});
