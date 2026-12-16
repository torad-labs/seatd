import { afterEach, describe, expect, setDefaultTimeout, test } from "@seatd/host/_seated-tests";
import { createContainmentMembershipMemory } from "@seatd/host/containment-membership.memory";
import { createProcessFactsMemory, type ProcessFactsMemory } from "@seatd/host/process-facts.memory";
import type {
  OpenFiles,
  ProcessFact,
  ProcessFacts,
  ProcessIdentity,
  ProcessUse,
  Read,
} from "@seatd/host/process-facts.port";
import { type ProcessStart, parseProcessStart, type StartForm } from "@seatd/host/process-start";
import type { SimScript } from "#adapters/sim-backend/sim-backend.adapter.ts";
import { createProcessObserver } from "#adapters/transcripts/process-observation.adapter.ts";
import { type AbsolutePath, parseAbsolutePath } from "#kernel/absolute-path.ts";
import { createCleanups } from "./_cleanups.ts";
import { appendTo } from "./_fleet.ts";
import { type BootedDaemon, bootDaemon, claudeTranscriptPath, drive, makeHome, unwrap } from "./_harness.ts";

/*
 * What following each running seat's session name costs, and what it still sees (33-session-names.md section 4). An
 * idle seat's session is not looked up again while nothing about the seat has changed: a change shows first in its
 * process, its screen, its binding, its declaration or its profile. The process table is the edge every lookup reads,
 * so its reads are what is counted, against seats of a program that has no session name to follow. Only the PTY (sim
 * seats), the process table and the clock are fakes; the transcripts are files the test writes where Claude Code does.
 */

const TEST_TIMEOUT_MS = 60_000;
setDefaultTimeout(TEST_TIMEOUT_MS);

/** How often the names are read, and the slice the manual clock moves by between real yields. */
const WATCH_MS = 2000;
const SLICE_MS = 20;
/** How long the daemon gets, in real time with the clock still, to finish a rename a read started. */
const REAL_WAIT_MS = 5000;
const REAL_POLL_MS = 5;
const SEATS = 3;
const IDLE_PERIODS = 10;
const SETTLE_PERIODS = 3;
const FIRST_START = 7_000_000;
const TURNS = 8;
const SESSION_PREFIX = "c1a2b3d4-0000-4000-8000-0000000000";
const OTHER_SESSION = "c1a2b3d4-0000-4000-8000-0000000000ff";

const cleanups = createCleanups();
afterEach(cleanups.runAll);

/** The process table, its reads counted by the pid each names. */
interface CountedTable {
  readonly facts: ProcessFacts;
  readonly table: ProcessFactsMemory;
  readsOf(pids: readonly number[]): number;
  reset(): void;
}

function countedTable(): CountedTable {
  const table = createProcessFactsMemory();
  const reads = new Map<number, number>();
  const counted = <Value>(pid: number, read: () => Value): Value => {
    reads.set(pid, (reads.get(pid) ?? 0) + 1);
    return read();
  };
  const facts: ProcessFacts = {
    isReadByThread: table.isReadByThread,
    fact: (pid: number): Read<ProcessFact> => counted(pid, () => table.fact(pid)),
    identity: (pid: number): Read<ProcessIdentity> => counted(pid, () => table.identity(pid)),
    threads: (pid: number): Read<readonly string[]> => counted(pid, () => table.threads(pid)),
    children: (pid: number): Read<readonly number[]> => counted(pid, () => table.children(pid)),
    hasTerminalInputWait: (fact: ProcessFact): boolean =>
      counted(fact.pid, () => table.hasTerminalInputWait(fact)),
    openFiles: (pid: number, limit: number): Read<OpenFiles> =>
      counted(pid, () => table.openFiles(pid, limit)),
    openPaths: (pid: number, limit: number): Read<readonly string[]> =>
      counted(pid, () => table.openPaths(pid, limit)),
    environment: (pid: number, names: readonly string[]): Read<ReadonlyMap<string, string | undefined>> =>
      counted(pid, () => table.environment(pid, names)),
    use: (pid: number): Read<ProcessUse> => counted(pid, () => table.use(pid)),
    onTerminal: (device: number): Read<readonly number[]> => table.onTerminal(device),
    ofUser: (): Read<readonly number[]> => table.ofUser(),
    startAs: (start: ProcessStart, form: StartForm): string | undefined => table.startAs(start, form),
  };
  return {
    facts,
    table,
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

function absolute(raw: string): AbsolutePath {
  const parsed = parseAbsolutePath(raw);
  if (!parsed.ok) {
    throw new Error(`test path refused: ${raw}`);
  }
  return parsed.value;
}

async function bootWatched(): Promise<Watched> {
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

/** Puts the seat's process in the table, so a read of it finds a live process, and answers its pid. */
async function tabled(watched: Watched, seat: string): Promise<number> {
  const { pid } = unwrap(await watched.daemon.host.status(seat)).process;
  if (pid === undefined || pid === null) {
    throw new Error(`${seat} has no process`);
  }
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
    run: "sleeping",
    cpuTicks: 0,
    command: "claude",
  });
  return pid;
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

/** A Claude Code seat resumed into `sessionId`, whose transcript holds a turn unless `isBegun` is false. */
async function claudeSeat(
  watched: Watched,
  seat: string,
  session: { readonly sessionId: string; readonly isBegun: boolean },
): Promise<number> {
  const { daemon, workDir } = watched;
  if (session.isBegun) {
    const turn = { type: "user", message: { role: "user", content: "hi" }, sessionId: session.sessionId };
    await appendTo(transcriptOf(watched, session.sessionId), `${JSON.stringify(turn)}\n`);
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

describe("following idle seats' session names", () => {
  test("an idle seat whose session name is followed costs the process table no more than a seat with none to follow", async () => {
    const watched = await bootWatched();
    const { daemon, counted } = watched;
    const followed: number[] = [];
    const plain: number[] = [];
    for (let index = 0; index < SEATS; index += 1) {
      followed.push(
        await claudeSeat(watched, `named-${index}`, {
          sessionId: `${SESSION_PREFIX}0${index}`,
          isBegun: true,
        }),
      );
      unwrap(
        await daemon.host.spawn({ seat: `plain-${index}`, provider: "/bin/cat", workDir: watched.workDir }),
      );
      plain.push(await tabled(watched, `plain-${index}`));
    }
    await advance(daemon, SETTLE_PERIODS * WATCH_MS);
    counted.reset();
    await advance(daemon, IDLE_PERIODS * WATCH_MS);
    const followedReads = counted.readsOf(followed);
    const plainReads = counted.readsOf(plain);
    expect(followedReads).toBeLessThanOrEqual(plainReads);

    // And once idle a long while, a name the person gives the session still renames the seat within one read.
    await appendTo(
      transcriptOf(watched, `${SESSION_PREFIX}00`),
      customTitle("Composer fix", `${SESSION_PREFIX}00`),
    );
    await advance(daemon, WATCH_MS);
    expect(await isListedSoon(daemon, "work-composer-fix")).toBe(true);
  });
});

describe("what a followed seat still shows", () => {
  test("a seat whose program is replaced by one in another session follows the new session's name", async () => {
    const watched = await bootWatched();
    const { daemon } = watched;
    await claudeSeat(watched, "builder", { sessionId: `${SESSION_PREFIX}10`, isBegun: true });
    await advance(daemon, SETTLE_PERIODS * WATCH_MS);
    unwrap(await drive(daemon.root, daemon.host.stop("builder")));
    await advance(daemon, WATCH_MS);
    // The next program resumes another session and draws nothing.
    await claudeSeat(watched, "builder", { sessionId: OTHER_SESSION, isBegun: true });
    await advance(daemon, SETTLE_PERIODS * WATCH_MS);
    await appendTo(transcriptOf(watched, OTHER_SESSION), customTitle("Second thought", OTHER_SESSION));
    await advance(daemon, WATCH_MS);
    expect(await isListedSoon(daemon, "work-second-thought")).toBe(true);
  });

  test("a seat whose session begins long after its program started follows that session's name", async () => {
    const watched = await bootWatched();
    const { daemon } = watched;
    const sessionId = `${SESSION_PREFIX}20`;
    await claudeSeat(watched, "late", { sessionId, isBegun: false });
    await advance(daemon, IDLE_PERIODS * WATCH_MS);
    // The person types; the program draws, and only just under a period later writes the session's first lines and
    // its name, so a read most likely falls between the two.
    unwrap(await daemon.host.write({ seat: "late", bytes: "begin\r" }));
    await advance(daemon, WATCH_MS - SLICE_MS);
    const turn = { type: "user", message: { role: "user", content: "begin" }, sessionId };
    await appendTo(
      transcriptOf(watched, sessionId),
      `${JSON.stringify(turn)}\n${customTitle("Late start", sessionId)}`,
    );
    await advance(daemon, WATCH_MS);
    expect(await isListedSoon(daemon, "work-late-start")).toBe(true);
  });
});
