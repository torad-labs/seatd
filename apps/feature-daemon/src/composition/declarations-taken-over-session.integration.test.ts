import { describe, expect, test } from "bun:test";
import { hostObserver } from "#adapters/transcripts/_process-scope-fixtures.ts";
import {
  claudeTranscriptPath,
  claudeTurns,
  layoutOf,
  withAsyncHome,
  writeClaudeRecord,
  writeFile,
} from "#adapters/transcripts/_transcript-locator-fixtures.ts";
import { createTranscriptAdapter } from "#adapters/transcripts/transcript.adapter.ts";
import type { SeatProcess } from "#adapters/transcripts/transcript-locator.adapter.ts";
import { createDeclarationRepositoryMemory } from "#features/declarations/declaration.repository.memory.ts";
import type { StoredDeclaration } from "#features/declarations/declaration.types.ts";
import {
  createDeclarationsService,
  type DeclarationsService,
} from "#features/declarations/declarations.service.ts";
import { createRunningSessionMemory } from "#features/declarations/running-session.memory.ts";
import type { HarnessCatalog } from "#features/harnesses/harness-catalog.policy.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import { episodeStartOf, HOLDING, RESTART, registerAgain, SEAT, started } from "./_pipe-seat-world.ts";
import { createSeatWorld, type SeatWorld, until } from "./_seat-world.ts";
import { createCountingIds, PROVIDER_TRUST } from "./_seat-world-parts.ts";
import { createSeatProcessReader, declaredHarnessesOf } from "./fleet-bridges.ts";
import { harnessCatalogFrom } from "./harness-profile-config.ts";
import { createSeatControlBridge } from "./seat-control-bridge.ts";

/*
 * A Claude seat whose process the daemon took over after a restart: its declaration, as the earlier daemon left it,
 * names the session its launch resumed, while Claude Code runs another, which only the process's own record names
 * (15-fleet-commands.md section 8). The taken-over process is the seat's own, so the session its record names is
 * recorded onto the seat's declaration as for a process this daemon started, and a resume after it exits continues it.
 * The seat service, the pipe seat registered again, the declarations service and the transcript lookup are the
 * daemon's own, wired as the root wires them; the record and the transcripts are files on disk.
 */

const WORK_DIR = "/home/m/eli";
/** The session the launch resumed, which the declaration the earlier daemon left names. */
const LAUNCHED = "cfb182dd-0000-4000-8000-000000000001";
/** The session Claude Code runs, which only its record names. */
const RUNNING = "e2955dba-0000-4000-8000-000000000002";
/** A session the seat is declared with again, and nothing else changed, once the daemon has taken its process over. */
const REDECLARED = "0dd5e551-0000-4000-8000-000000000003";
/** How long after its process started Claude Code writes its record. */
const RECORDED_AFTER_START_MS = 400;

interface Rig {
  readonly next: SeatWorld;
  readonly token: string;
  readonly declarations: DeclarationsService;
  readonly transcripts: ReturnType<typeof createTranscriptAdapter>;
  readonly process: SeatProcess;
  storedSession(): string | undefined;
}

function harnesses(): HarnessCatalog {
  const catalog = harnessCatalogFrom(undefined);
  if (!catalog.ok) {
    throw new Error(catalog.error);
  }
  return catalog.value;
}

/** The row the earlier daemon left: claude in the seat's folder, resuming the session its launch named. */
function rowLeft(seat: SeatName, at: number): StoredDeclaration {
  return {
    seat,
    provider: "claude",
    workDir: WORK_DIR,
    model: undefined,
    effort: "high",
    extraArgs: [],
    harnessSessionId: LAUNCHED,
    endpoint: undefined,
    declaredAt: at,
    updatedAt: at,
  };
}

/**
 * A Claude pipe seat declared resuming `LAUNCHED`, its daemon restarted, and its process registered again with the next
 * one, whose declarations service and transcript lookup are built over it as the root builds them.
 */
async function rigged(homeDir: string): Promise<Rig> {
  const first = createSeatWorld({ isCapping: true, holding: HOLDING });
  const seat = await started(first);
  const rows = createDeclarationRepositoryMemory();
  rows.put(rowLeft(SEAT, first.clock.now()));
  const launchedAt = episodeStartOf(first, seat.spawned);
  const { next } = await registerAgain(first, seat, RESTART);
  const catalog = harnesses();
  const declarations = createDeclarationsService({
    repository: rows,
    seats: createSeatControlBridge({
      seats: next.seats,
      config: { harnesses: catalog, trustSettings: PROVIDER_TRUST.settings, seatEnv: {} },
      files: PROVIDER_TRUST.files,
    }),
    clock: next.clock,
    ids: createCountingIds(),
    runningSessions: createRunningSessionMemory(),
    harnesses: declaredHarnessesOf(catalog),
    logger: next.logger,
  });
  const storedSession = (): string | undefined => {
    const read = rows.get(SEAT);
    if (read?.ok !== true) {
      throw new Error("the seat's row is gone or damaged");
    }
    return read.value.harnessSessionId;
  };
  const getProcess = createSeatProcessReader({ seats: next.seats, episodes: next.episodes });
  const transcripts = createTranscriptAdapter({
    processObserver: hostObserver(),
    homeDir,
    layoutOf,
    getDeclaration: () => {
      const harnessSessionId = storedSession();
      if (harnessSessionId === undefined) {
        return { provider: "claude", workDir: WORK_DIR };
      }
      return { provider: "claude", workDir: WORK_DIR, harnessSessionId };
    },
    getProcess,
    recordRunningSession: (recorded: SeatName, sessionId: string, process: SeatProcess): void => {
      declarations.recordRunningSession(recorded, sessionId, process);
    },
  });
  const taken = getProcess(SEAT);
  if (taken === undefined || taken.startedAtMs !== launchedAt) {
    throw new Error("the seat's process was not taken over as it began");
  }
  writeFile(claudeTranscriptPath(homeDir, WORK_DIR, LAUNCHED), claudeTurns("earlier", "the launch's reply"));
  writeFile(claudeTranscriptPath(homeDir, WORK_DIR, RUNNING), claudeTurns("now", "the running reply"));
  return { next, token: seat.plan.token, declarations, transcripts, process: taken, storedSession };
}

/** Claude Code writes the record of the taken-over process, naming `sessionId`. */
function recordNames(homeDir: string, rig: Rig, sessionId: string): void {
  writeClaudeRecord(homeDir, {
    pid: rig.process.pid,
    sessionId,
    cwd: WORK_DIR,
    startedAt: rig.process.startedAtMs + RECORDED_AFTER_START_MS,
    writtenAtMs: rig.process.startedAtMs + RECORDED_AFTER_START_MS,
  });
}

/** The seat's caller reports its process exited, and the seat leaves the list once its scope is stopped. */
async function exits(rig: Rig): Promise<void> {
  rig.next.seats.pipes.report(SEAT, {
    token: rig.token,
    event: { kind: "exited", exit: { code: 0, signal: undefined } },
  });
  await until(() => rig.next.seats.summary(SEAT) === undefined);
}

function withRig(run: (rig: Rig, homeDir: string) => Promise<void> | void): Promise<void> {
  return withAsyncHome(async (homeDir: string): Promise<void> => {
    await run(await rigged(homeDir), homeDir);
  });
}

describe("a Claude seat whose process the daemon took over after a restart", () => {
  test("has the session its record names in its declaration, and a resume after it exits continues that one", async () => {
    await withRig(async (rig, homeDir) => {
      recordNames(homeDir, rig, RUNNING);

      rig.transcripts.locate(SEAT);

      expect(rig.storedSession()).toBe(RUNNING);
      await exits(rig);
      const resumed = await rig.declarations.resume({ seat: SEAT });
      expect(resumed.ok).toBe(true);
      expect(rig.next.launcher.processes.at(-1)?.spec.args.slice(-2)).toEqual(["--resume", RUNNING]);
    });
  });

  test("keeps the session its launch resumed while its record has not appeared", async () => {
    await withRig((rig) => {
      rig.transcripts.locate(SEAT);

      expect(rig.storedSession()).toBe(LAUNCHED);
    });
  });
});

describe("a Claude seat taken over, declared again while its process runs", () => {
  test("declared again with only another session after the takeover takes the session its record names, which a resume continues", async () => {
    await withRig(async (rig, homeDir) => {
      const declared = rig.declarations.declare({
        seat: SEAT,
        provider: "claude",
        workDir: WORK_DIR,
        harnessSessionId: REDECLARED,
      });
      expect(declared.ok).toBe(true);
      recordNames(homeDir, rig, RUNNING);

      rig.transcripts.locate(SEAT);

      expect(rig.storedSession()).toBe(RUNNING);
      await exits(rig);
      expect((await rig.declarations.resume({ seat: SEAT })).ok).toBe(true);
      expect(rig.next.launcher.processes.at(-1)?.spec.args.slice(-2)).toEqual(["--resume", RUNNING]);
    });
  });

  test("declared again with only another session after the record first spoke is handed the record's session again, which a resume continues", async () => {
    await withRig(async (rig, homeDir) => {
      recordNames(homeDir, rig, RUNNING);
      rig.transcripts.locate(SEAT);
      expect(rig.storedSession()).toBe(RUNNING);

      const declared = rig.declarations.declare({
        seat: SEAT,
        provider: "claude",
        workDir: WORK_DIR,
        harnessSessionId: REDECLARED,
      });
      expect(declared.ok).toBe(true);
      expect(rig.storedSession()).toBe(REDECLARED);

      rig.transcripts.locate(SEAT);

      expect(rig.storedSession()).toBe(RUNNING);
      await exits(rig);
      expect((await rig.declarations.resume({ seat: SEAT })).ok).toBe(true);
      expect(rig.next.launcher.processes.at(-1)?.spec.args.slice(-2)).toEqual(["--resume", RUNNING]);
    });
  });
});

describe("a Claude seat taken over, declared again as another model", () => {
  // Another model rather than another folder: the record is matched by the folder the row names, so a row moved to
  // another folder never finds this process's record, and nothing would be handed over to refuse.
  test("declared again as another model after the takeover keeps its session, whatever the old process's record names", async () => {
    await withRig((rig, homeDir) => {
      const declared = rig.declarations.declare({
        seat: SEAT,
        provider: "claude",
        workDir: WORK_DIR,
        model: "opus",
      });
      expect(declared.ok).toBe(true);
      recordNames(homeDir, rig, RUNNING);

      rig.transcripts.locate(SEAT);

      expect(rig.storedSession()).toBe(LAUNCHED);
    });
  });
});
