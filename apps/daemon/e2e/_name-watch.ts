import { createContainmentMembershipMemory } from "@seatd/host/containment-membership.memory";
import { createProcessFactsMemory, type ProcessFactsMemory } from "@seatd/host/process-facts.memory";
import type {
  OpenFiles,
  ProcessCpu,
  ProcessFact,
  ProcessFacts,
  ProcessIdentity,
  ProcessUse,
  Read,
} from "@seatd/host/process-facts.port";
import { type ProcessStart, parseProcessStart, type StartForm } from "@seatd/host/process-start";
import type { SimScript } from "#adapters/sim-backend/sim-backend.adapter.ts";
import { createProcessObserver } from "#adapters/transcripts/process-observation.adapter.ts";
import { absolute } from "#kernel/_seat-names.ts";
import type { AbsolutePath } from "#kernel/absolute-path.ts";
import type { Cleanups } from "./_cleanups.ts";
import { appendTo, BUILDER_SESSION, type FleetScene, userTurn } from "./_fleet.ts";
import { type BootedDaemon, bootDaemon, claudeTranscriptPath, drive, makeHome, unwrap } from "./_harness.ts";

/*
 * A daemon for the name-watch tests (docs/architecture.md section 4): its seats are sim PTYs, its process table is in
 * memory with every read of it counted by the pid it names, and its clock is moved by the test. The transcripts are
 * files the test writes where Claude Code does.
 */

/** How often the names are read, and the slice the manual clock moves by between real yields. */
const WATCH_MS = 2000;
const SLICE_MS = 20;
/** How long the daemon gets, in real time with the clock still, to finish a rename a read started. */
const REAL_WAIT_MS = 5000;
const REAL_POLL_MS = 5;
const FIRST_START = 7_000_000;
const TURNS = 8;
const SESSION_PREFIX = "c1a2b3d4-0000-4000-8000-0000000000";

/**
 * The process table, its reads counted by the pid each names. A pid made unreadable answers every read of it as a
 * host does that cannot read the process for a moment, as under load.
 */
interface CountedTable {
  readonly facts: ProcessFacts;
  readonly table: ProcessFactsMemory;
  readonly unreadable: Set<number>;
  readsOf(pids: readonly number[]): number;
  reset(): void;
}

function countedTable(): CountedTable {
  const table = createProcessFactsMemory();
  const reads = new Map<number, number>();
  const unreadable = new Set<number>();
  const counted = <Value>(pid: number, read: () => Value): Value => {
    reads.set(pid, (reads.get(pid) ?? 0) + 1);
    return read();
  };
  const readable = <Value>(pid: number, read: () => Read<Value>): Read<Value> =>
    counted(pid, (): Read<Value> => {
      if (unreadable.has(pid)) {
        return { kind: "unreadable", reason: "the host could not read the process" };
      }
      return read();
    });
  const facts: ProcessFacts = {
    fact: (pid: number): Read<ProcessFact> => readable(pid, () => table.fact(pid)),
    identity: (pid: number): Read<ProcessIdentity> => readable(pid, () => table.identity(pid)),
    threads: (pid: number): Read<readonly string[]> => readable(pid, () => table.threads(pid)),
    children: (pid: number): Read<readonly number[]> => readable(pid, () => table.children(pid)),
    hasTerminalInputWait: (fact: ProcessFact): boolean =>
      counted(fact.pid, () => table.hasTerminalInputWait(fact)),
    openFiles: (pid: number, limit: number): Read<OpenFiles> =>
      readable(pid, () => table.openFiles(pid, limit)),
    openPaths: (pid: number, limit: number): Read<readonly string[]> =>
      readable(pid, () => table.openPaths(pid, limit)),
    environment: (pid: number, names: readonly string[]): Read<ReadonlyMap<string, string | undefined>> =>
      readable(pid, () => table.environment(pid, names)),
    use: (pid: number): Read<ProcessUse> => readable(pid, () => table.use(pid)),
    cpu: (pid: number): Read<ProcessCpu> => readable(pid, () => table.cpu(pid)),
    onTerminal: (device: number): Read<readonly number[]> => table.onTerminal(device),
    ofUser: (): Read<readonly number[]> => table.ofUser(),
    inGroup: (pgid: number): Read<readonly number[]> => table.inGroup(pgid),
    startAs: (start: ProcessStart, form: StartForm): string | undefined => table.startAs(start, form),
  };
  return {
    facts,
    table,
    unreadable,
    readsOf: (pids: readonly number[]): number =>
      pids.reduce((total, pid) => total + (reads.get(pid) ?? 0), 0),
    reset: (): void => reads.clear(),
  };
}

/** A program that draws nothing until it is written to, and then a line for each write. */
function quietScript(): SimScript {
  const output = new TextEncoder().encode("drawn\r\n");
  return { turns: Array.from({ length: TURNS }, () => ({ output, exitCode: undefined })) };
}

/** A booted daemon over a counted process table, with a folder its seats work in and a home for their transcripts. */
interface Watched {
  readonly daemon: BootedDaemon;
  readonly counted: CountedTable;
  readonly workDir: string;
  readonly transcriptHome: AbsolutePath;
}

async function bootWatched(cleanups: Cleanups): Promise<Watched> {
  const home = await makeHome();
  cleanups.add(() => home.remove());
  const workDir = `${home.dir}/work`;
  const transcriptHome = absolute(`${home.dir}/harness-home`);
  await Bun.spawn(["mkdir", "-p", workDir, transcriptHome]).exited;
  const counted = countedTable();
  const daemon = await bootDaemon(home, {
    processObserver: createProcessObserver({
      facts: counted.facts,
      membership: createContainmentMembershipMemory(),
    }),
    scriptFor: quietScript,
    storage: "sqlite-file",
    transcriptHomeDir: transcriptHome,
  });
  cleanups.add(async () => {
    await daemon.stop();
  });
  return { daemon, counted, workDir, transcriptHome };
}

/** Puts a process in the table, so a read of it finds a live process, and answers its pid. */
function putProcess(watched: Watched, pid: number): number {
  const start = parseProcessStart(String(FIRST_START + pid));
  if (start === undefined) {
    throw new Error("no start");
  }
  watched.counted.table.put({
    pid,
    start,
    parent: 1,
    terminal: 0,
    group: pid,
    foregroundGroup: 0,
    isSessionLeader: false,
    run: "sleeping",
    cpuTicks: 0,
    command: "claude",
  });
  return pid;
}

/** Puts the seat's process in the table and answers its pid. */
async function tabled(watched: Watched, seat: string): Promise<number> {
  const { pid } = unwrap(await watched.daemon.host.status(seat)).process;
  if (pid === undefined || pid === null) {
    throw new Error(`${seat} has no process`);
  }
  return putProcess(watched, pid);
}

function transcriptOf(watched: Watched, sessionId: string): string {
  return claudeTranscriptPath({
    transcriptHome: watched.transcriptHome,
    workDir: watched.workDir,
    sessionId,
  });
}

function customTitle(name: string, sessionId: string): string {
  return `${JSON.stringify({ type: "custom-title", customTitle: name, sessionId })}\n`;
}

/** The declared session's transcript in a scene, seeded with a turn and whatever `before` adds. */
async function seededTranscript(scene: FleetScene, before: string): Promise<string> {
  const transcript = claudeTranscriptPath({
    transcriptHome: scene.transcriptHome,
    workDir: scene.workDir,
    sessionId: BUILDER_SESSION,
  });
  await appendTo(transcript, `${userTurn("hi")}${before}`);
  return transcript;
}

/** The first lines of a session's transcript: a person's turn. */
function firstTurn(sessionId: string): string {
  return `${JSON.stringify({ type: "user", message: { role: "user", content: "hi" }, sessionId })}\n`;
}

/** A Claude Code seat resumed into `sessionId`, whose transcript holds a turn unless `isBegun` is false. */
async function claudeSeat(
  watched: Watched,
  seat: string,
  session: { readonly sessionId: string; readonly isBegun: boolean },
): Promise<number> {
  const { daemon, workDir } = watched;
  if (session.isBegun) {
    await appendTo(transcriptOf(watched, session.sessionId), firstTurn(session.sessionId));
  }
  unwrap(
    await daemon.host.declare({ seat, provider: "claude", workDir, harnessSessionId: session.sessionId }),
  );
  unwrap(await drive(daemon.root, daemon.host.resume(seat)));
  return tabled(watched, seat);
}

/** Moves the manual clock by `ms`, a slice at a time, yielding to real I/O between slices. */
async function advance(daemon: BootedDaemon, ms: number): Promise<void> {
  for (let moved = 0; moved < ms; moved += SLICE_MS) {
    daemon.root.clock.advance(SLICE_MS);
    await Bun.sleep(1);
  }
}

async function seatNames(daemon: BootedDaemon): Promise<readonly string[]> {
  return unwrap(await daemon.host.list()).seats.map((row) => row.seat);
}

/** Whether `name` is listed within a few real seconds, the clock held still: a read already begun finishes. */
async function isListedSoon(daemon: BootedDaemon, name: string): Promise<boolean> {
  const deadline = Date.now() + REAL_WAIT_MS;
  while (Date.now() < deadline) {
    if ((await seatNames(daemon)).includes(name)) {
      return true;
    }
    await Bun.sleep(REAL_POLL_MS);
  }
  return false;
}

export type { Watched };
export {
  advance,
  bootWatched,
  claudeSeat,
  customTitle,
  firstTurn,
  isListedSoon,
  putProcess,
  SESSION_PREFIX,
  SLICE_MS,
  seatNames,
  seededTranscript,
  tabled,
  transcriptOf,
  WATCH_MS,
};
