import { createMemoryLogger } from "@seatd/host/logger.memory";
import { hostObserver } from "#adapters/transcripts/_process-scope-fixtures.ts";
import { appendLine } from "#adapters/transcripts/_transcript-adapter-fixtures.ts";
import { harnessLayoutOf } from "#adapters/transcripts/_transcript-layouts.ts";
import {
  claudeTranscriptPath,
  jsonLines,
  setModifiedAt,
  withAsyncHome,
  writeFile,
} from "#adapters/transcripts/_transcript-locator-fixtures.ts";
import { createSeatReadingWork } from "#adapters/transcripts/seat-reading.adapter.ts";
import { createTranscriptAdapter } from "#adapters/transcripts/transcript.adapter.ts";
import { builtInProfileOf } from "#features/harnesses/configured-profile.policy.ts";
import { createPipeQueue } from "#features/messaging/pipe-queue.service.ts";
import { createTurnInboxRepositoryMemory } from "#features/messaging/turn-inbox.repository.memory.ts";
import type { TurnInboxRepository } from "#features/messaging/turn-inbox.repository.ts";
import type { StoredTurnMessage } from "#features/messaging/turn-inbox.types.ts";
import { takeLine } from "#features/seats/_pipe-take.ts";
import type { PipeLineOut } from "#features/seats/seat-pipe-input.types.ts";
import { settle as settleTurns } from "#kernel/_settle.ts";
import type { PipeTarget } from "#kernel/pipe-target.ts";
import {
  CALLER_PID,
  episodeStartOf,
  HOLDING,
  type Planned,
  RESTART,
  type RegisteredAgain,
  registerAgain,
  SEAT,
  started,
} from "./_pipe-seat-world.ts";
import { createSeatWorld, type SeatWorld } from "./_seat-world.ts";
import { createSeatProcessReader } from "./fleet-bridges.ts";
import { createPipeSessionBridge } from "./pipe-session-bridge.ts";

/*
 * What the busy pipe seat tests share: a Claude Desktop session that was busy when the daemon restarted
 * (docs/architecture.md), read as the daemon reads it once the session's launcher has registered it again, its running
 * turn's last record a Bash tool call still running, and the seat's pipe inbox as the daemon wires it
 * (docs/harness-profiles.md). The seat service, its episodes, the seat process, the transcript lookup and the pipe
 * inbox are the daemon's own; the files are on disk, and the clock is the world's.
 */

const CLAUDE = builtInProfileOf("claude");
const WORK_DIR = "/home/m/lab";
const REPLACEMENT_WORK_DIR = "/home/m/other";
const REPLACEMENT_PID = 7200;
/** The session the launch resumed, which Claude Code left for a new one as it started: nothing writes it now. */
const RESUMED = "cfb182dd-0000-4000-8000-000000000001";
/** The session the process runs, which only its own record names. */
const LIVE = "e2955dba-0000-4000-8000-000000000002";
const HOUR_MS = 3_600_000;
/** The running turn's last record, a tool call that is still running across the restart. */
const BUSY_SINCE_MS = 60_000;
const RECORDED_AFTER_START_MS = 400;
const TICK_MS = 1000;
const SETTLE_TURNS = 50;
const WORDS = "And the docs, when you are done";
/** The uuid seatd gives the message, which Claude Code writes on the user record of the turn it begins. */
const MESSAGE_UUID = "5eed0000-0000-4000-8000-000000000001";

interface Rig {
  readonly again: RegisteredAgain;
  readonly scope: Planned["scope"];
  readonly token: string;
  readonly reading: ReturnType<typeof createSeatReadingWork>;
  readonly transcripts: ReturnType<typeof createTranscriptAdapter>;
  readonly livePath: string;
  readonly sessionId: string;
  replaceWithoutTranscript(): void;
}

/** Claude Code's record of its live process, as 2.1.328 writes it, busy since a moment before the restart. */
function writeRecord(homeDir: string, launchedAt: number): void {
  const busySince = launchedAt + BUSY_SINCE_MS;
  const path = `${homeDir}/.claude/sessions/${CALLER_PID}.json`;
  writeFile(
    path,
    JSON.stringify({
      pid: CALLER_PID,
      cwd: WORK_DIR,
      sessionId: LIVE,
      startedAt: launchedAt + RECORDED_AFTER_START_MS,
      kind: "interactive",
      entrypoint: "claude-desktop",
      status: "busy",
      statusUpdatedAt: busySince,
      updatedAt: busySince,
    }),
  );
  setModifiedAt(path, busySince);
}

/** The session the launch resumed, its last turn done an hour before, and the live one, a tool call running. */
function writeTranscripts(homeDir: string, launchedAt: number): string {
  const at = (ms: number): string => new Date(ms).toISOString();
  writeFile(
    claudeTranscriptPath(homeDir, WORK_DIR, RESUMED),
    jsonLines([
      {
        type: "user",
        uuid: "u-resumed",
        timestamp: at(launchedAt - HOUR_MS),
        message: { content: "earlier" },
      },
      { type: "system", subtype: "turn_duration", timestamp: at(launchedAt - HOUR_MS) },
    ]),
  );
  const livePath = claudeTranscriptPath(homeDir, WORK_DIR, LIVE);
  writeFile(
    livePath,
    jsonLines([
      {
        type: "user",
        uuid: "u-live",
        timestamp: at(launchedAt + BUSY_SINCE_MS - 1),
        message: { content: "go" },
      },
      {
        type: "assistant",
        uuid: "a-live",
        timestamp: at(launchedAt + BUSY_SINCE_MS),
        message: { content: [{ type: "tool_use", id: "t-1", name: "Bash", input: { command: "make" } }] },
      },
    ]),
  );
  return livePath;
}

type RigPrepare = (world: SeatWorld, seat: Planned) => Promise<void>;

/** A busy Desktop session's pipe seat, launched resuming `RESUMED`, its daemon restarted, registered again. */
async function rigged(
  homeDir: string,
  prepare: RigPrepare = (): Promise<void> => Promise.resolve(),
): Promise<Rig> {
  const first = createSeatWorld({ isCapping: true, holding: HOLDING });
  const seat = await started(first);
  const launchedAt = episodeStartOf(first, seat.spawned);
  writeRecord(homeDir, launchedAt);
  const livePath = writeTranscripts(homeDir, launchedAt);
  await prepare(first, seat);
  const again = await registerAgain(first, seat, RESTART);
  const processOf = createSeatProcessReader({ seats: again.next.seats, episodes: again.next.episodes });
  const declaration = { provider: "claude", workDir: WORK_DIR, harnessSessionId: RESUMED };
  const replaceWithoutTranscript = (): void => {
    const { next } = again;
    next.pids.run(REPLACEMENT_PID);
    const replaced = next.seats.pipes.report(SEAT, {
      token: seat.plan.token,
      event: { kind: "replaced", pid: REPLACEMENT_PID },
    });
    if (!replaced.ok) {
      throw new Error(replaced.error);
    }
    declaration.workDir = REPLACEMENT_WORK_DIR;
    declaration.harnessSessionId = "";
  };
  const reading = createSeatReadingWork({
    homeDir,
    observer: hostObserver(),
    recordRunningSession: (): void => undefined,
  });
  reading.takeTable({
    seats: { [SEAT]: { declaration, launchEnv: undefined, process: processOf(SEAT), binding: undefined } },
    seatProcesses: [],
    layouts: { claude: harnessLayoutOf("claude") ?? null },
  });
  const transcripts = createTranscriptAdapter({
    processObserver: hostObserver(),
    homeDir,
    layoutOf: harnessLayoutOf,
    getDeclaration: () => declaration,
    getProcess: processOf,
  });
  return {
    again,
    scope: seat.scope,
    token: seat.plan.token,
    reading,
    transcripts,
    livePath,
    sessionId: LIVE,
    replaceWithoutTranscript,
  };
}

function withRig(run: (rig: Rig) => Promise<void>, prepare?: RigPrepare): Promise<void> {
  return withAsyncHome(async (homeDir: string): Promise<void> => {
    await run(await rigged(homeDir, prepare));
  });
}

interface PipeInboxOptions {
  readonly inbox?: TurnInboxRepository | undefined;
  readonly waiting?: readonly StoredTurnMessage[] | undefined;
}

/**
 * The seat's pipe inbox as the daemon wires it, and its once-a-second look. The uuid its session gives the message is
 * always MESSAGE_UUID, and the queue's own ids come from `newId`.
 */
function pipeInboxOf(
  rig: Rig,
  newId = (): string => MESSAGE_UUID,
  options: PipeInboxOptions = {},
): {
  readonly queue: ReturnType<typeof createPipeQueue>;
  settle(): Promise<void>;
  tick(): Promise<void>;
} {
  const { next } = rig.again;
  const queue = createPipeQueue({
    seat: SEAT,
    session: createPipeSessionBridge({
      seats: next.seats,
      harnessOf: () => CLAUDE,
      transcripts: rig.transcripts,
      newId: (): string => MESSAGE_UUID,
    }),
    clock: next.clock,
    logger: createMemoryLogger(),
    inbox: options.inbox ?? createTurnInboxRepositoryMemory(),
    ...(options.waiting !== undefined && { waiting: options.waiting }),
    run: next.clock.now(),
    sha256: (text: string): string => new Bun.CryptoHasher("sha256").update(text).digest("hex"),
    isReady: (): boolean => true,
    newId,
  });
  const settle = async (): Promise<void> => {
    await settleTurns(SETTLE_TURNS);
    await queue.settled();
  };
  return {
    queue,
    settle,
    tick: async (): Promise<void> => {
      next.clock.advance(TICK_MS);
      queue.tick();
      await settle();
    },
  };
}

type LauncherAsk = ReturnType<typeof takeLine>;

/** The seat's launcher asks for its next line, as one that carries input always is, saying it wrote `written`. */
function launcherAsks(rig: Rig, options: PipeTarget & { readonly written?: string }): LauncherAsk {
  return takeLine(rig.again.next.seats.pipes.inputs, {
    seat: SEAT,
    token: rig.token,
    written: options.written,
    childId: options.childId,
    cancelScope: options.cancelScope,
  });
}

/** The line the launcher's ask was answered with. */
function lineIn(answer: Awaited<LauncherAsk>): PipeLineOut {
  if (!answer.ok || answer.value === undefined) {
    throw new Error("the launcher was handed no line");
  }
  return answer.value;
}

/** The launcher writes the line its ask was handed and asks again: the line, and that next ask. */
async function launcherWrote(
  rig: Rig,
  asking: LauncherAsk,
  target: PipeTarget,
): Promise<{ readonly line: string; readonly next: LauncherAsk }> {
  const { id, line } = lineIn(await asking);
  return { line, next: launcherAsks(rig, { ...target, written: id }) };
}

/** Claude Code writes a record to the session's transcript, stamped with the world's clock. */
function sessionWrites(rig: Rig, record: Record<string, unknown>): void {
  const timestamp = new Date(rig.again.next.clock.now()).toISOString();
  appendLine(rig.livePath, { ...record, timestamp });
}

export type { PipeInboxOptions, Rig };
export {
  CLAUDE,
  launcherAsks,
  launcherWrote,
  lineIn,
  MESSAGE_UUID,
  pipeInboxOf,
  sessionWrites,
  TICK_MS,
  WORDS,
  withRig,
};
