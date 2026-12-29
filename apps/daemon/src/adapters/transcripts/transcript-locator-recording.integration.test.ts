import { describe, expect, test } from "bun:test";
import { seatNamed } from "#kernel/_seat-names.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import { hostObserver, processScopeFixture } from "./_process-scope-fixtures.ts";
import {
  adapterFor,
  layoutOf,
  placeOf,
  type TranscriptAdapter,
  withAsyncHome,
  withHome,
} from "./_transcript-locator-fixtures.ts";
import { LONE_ROLLOUT_BEGUN_MS, PROCESS_START_MS } from "./_transcript-moments.ts";
import { codexRoot, holdRollouts, writeRollout } from "./_transcript-rollouts.ts";
import { createTranscriptAdapter } from "./transcript.adapter.ts";
import type { SeatProcess } from "./transcript-locator.adapter.ts";

test("resumed and fresh writers in the same directory are identified by file, not unfamiliar flags", async () => {
  await withAsyncHome(async (homeDir) => {
    const workDir = "/work/shared";
    const root = codexRoot(homeDir);
    const resumedId = "01a13432-bddb-7501-9a6b-1221e5206dcd";
    const freshId = "01a13432-bddb-7501-9a6b-1221e5206dce";
    const flags = [
      "--future-switch",
      "--future-value",
      "01a13432-bddb-7501-9a6b-1221e5206dcc",
      "--another-value=01a13432-bddb-7501-9a6b-1221e5206dcb",
    ];
    const own = writeRollout({ root, sessionId: resumedId, cwd: workDir, startedAtMs: PROCESS_START_MS });
    const other = writeRollout({ root, sessionId: freshId, cwd: workDir, startedAtMs: Date.now() });
    await using writer = await holdRollouts([own], ["resume", ...flags, resumedId]);
    await using neighbour = await holdRollouts([other], flags);
    const scope = processScopeFixture([writer.process]);
    const neighbourScope = processScopeFixture([neighbour.process], {
      scope: "seatd-spawn-neighbour.scope",
      membership: scope.membership,
    });
    const resumed = { ...writer.process, scope: scope.scope };
    const fresh = { ...neighbour.process, scope: neighbourScope.scope };
    const recorded: string[] = [];
    const adapter = adapterFor(
      homeDir,
      {
        "builder-a": { provider: "codex", workDir, process: resumed },
        "builder-b": { provider: "codex", workDir, process: fresh },
      },
      { recordsInto: recorded, processObserver: scope.observer },
    );
    expect(writer.args).toEqual(["resume", ...flags, resumedId]);
    expect(neighbour.args).toEqual(flags);
    expect(adapter.locate(seatNamed("builder-a"))?.path).toBe(own);
    expect(adapter.locate(seatNamed("builder-b"))?.path).toBe(other);
    expect(adapter.runningSession(seatNamed("builder-a"))).toEqual({
      sessionId: resumedId,
      process: resumed,
    });
    expect(adapter.runningSession(seatNamed("builder-b"))).toEqual({ sessionId: freshId, process: fresh });
    expect(recorded).toContain(`builder-a:${resumedId}`);
    expect(recorded).toContain(`builder-b:${freshId}`);
  });
});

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
});
