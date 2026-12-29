import { afterEach, describe, expect, setDefaultTimeout, test } from "@seatd/host/_seated-tests";
import { awaitValue } from "./_awaits.ts";
import { createCleanups } from "./_cleanups.ts";
import { childEnvironment } from "./_cli.ts";
import { appendTo } from "./_fleet.ts";
import { drive, unwrap } from "./_harness.ts";
import {
  advance,
  bootWatched,
  claudeSeat,
  customTitle,
  firstTurn,
  isListedSoon,
  putProcess,
  SESSION_PREFIX,
  SLICE_MS,
  tabled,
  transcriptOf,
  WATCH_MS,
  type Watched,
} from "./_name-watch.ts";

/*
 * What following each running seat's session name costs, and what it still sees (33-session-names.md section 4). An
 * idle seat's session is looked up again only when something about the seat has changed, which shows first in its
 * process, its screen, its binding, its declaration, its profile or its folder, and once a minute for what none of
 * those show, such as a lookup that could not tell. The process table is the edge every lookup reads,
 * so its reads are what is counted, against seats of a program that has no session name to follow. Only the PTY (sim
 * seats), the process table and the clock are fakes; the transcripts are files the test writes where Claude Code does.
 */

const TEST_TIMEOUT_MS = 60_000;
setDefaultTimeout(TEST_TIMEOUT_MS);

const SEATS = 3;
const IDLE_PERIODS = 10;
const SETTLE_PERIODS = 3;
const OTHER_SESSION = "c1a2b3d4-0000-4000-8000-0000000000ff";
/** Past the first minute after a seat last drew, and a minute and two reads: what anything unmarked is seen within. */
const PAST_A_MINUTE_MS = 70_000;
const WITHIN_A_MINUTE_MS = 64_000;
const PIPE_ENTRY = Bun.fileURLToPath(new URL("../../pipe/src/main.ts", import.meta.url));
/** Owner may read, write and run it; the rest may read and run it. */
const EXECUTABLE = "755";

const cleanups = createCleanups();
afterEach(cleanups.runAll);

/** Three `/bin/cat` seats, which have no session name to follow, their processes in the table. */
async function plainSeats(watched: Watched): Promise<readonly number[]> {
  const plain: number[] = [];
  for (let index = 0; index < SEATS; index += 1) {
    const seat = `plain-${index}`;
    unwrap(await watched.daemon.host.spawn({ seat, provider: "/bin/cat", workDir: watched.workDir }));
    plain.push(await tabled(watched, seat));
  }
  return plain;
}

/** The process table's reads of `followed` and of `plain` over idle periods, after the seats settled. */
async function idleReads(
  watched: Watched,
  pids: { readonly followed: readonly number[]; readonly plain: readonly number[] },
): Promise<{ readonly followed: number; readonly plain: number }> {
  await advance(watched.daemon, SETTLE_PERIODS * WATCH_MS);
  watched.counted.reset();
  await advance(watched.daemon, IDLE_PERIODS * WATCH_MS);
  return { followed: watched.counted.readsOf(pids.followed), plain: watched.counted.readsOf(pids.plain) };
}

/**
 * A Claude Code session Claude Desktop runs through `seatd-pipe`, as seat `seat`: its program is named `claude` and
 * keeps its caller's pipes, here reading them as `cat` does. Its session's transcript holds a turn, and its process is
 * in the table.
 */
async function pipeSeat(watched: Watched, seat: string, sessionId: string): Promise<number> {
  const { daemon, workDir } = watched;
  const program = `${workDir}/.bin/claude`;
  await Bun.write(program, "#!/bin/sh\nexec cat\n");
  await Bun.spawn(["chmod", EXECUTABLE, program]).exited;
  await appendTo(transcriptOf(watched, sessionId), firstTurn(sessionId));
  const desktop = Bun.spawn(
    [process.execPath, PIPE_ENTRY, "--name", seat, "--", program, "--resume", sessionId],
    {
      cwd: workDir,
      env: childEnvironment({}, daemon.home.rootDir),
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  cleanups.add(async () => {
    await desktop.stdin.end();
    await desktop.exited;
  });
  const pid = await awaitValue(
    daemon,
    async () => {
      const row = unwrap(await daemon.host.list()).seats.find((listed) => listed.seat === seat);
      if (row?.isPipe === true && row.pid > 0) {
        return row.pid;
      }
    },
    { what: `${seat} running` },
  );
  return putProcess(watched, pid);
}

describe("following idle seats' session names", () => {
  test("an idle seat whose session name is followed costs the process table no more than a seat with none to follow", async () => {
    const watched = await bootWatched(cleanups);
    const followed: number[] = [];
    for (let index = 0; index < SEATS; index += 1) {
      const sessionId = `${SESSION_PREFIX}0${index}`;
      followed.push(await claudeSeat(watched, `named-${index}`, { sessionId, isBegun: true }));
    }
    const reads = await idleReads(watched, { followed, plain: await plainSeats(watched) });
    expect(reads.followed).toBeLessThanOrEqual(reads.plain);

    // And once idle a long while, a name the person gives the session still renames the seat within one read.
    await appendTo(
      transcriptOf(watched, `${SESSION_PREFIX}00`),
      customTitle("Composer fix", `${SESSION_PREFIX}00`),
    );
    await advance(watched.daemon, WATCH_MS);
    expect(await isListedSoon(watched.daemon, "work-composer-fix")).toBe(true);
  });

  test("an idle Claude Code session run through seatd-pipe costs the process table no more than a seat with none to follow", async () => {
    const watched = await bootWatched(cleanups);
    const followed: number[] = [];
    for (let index = 0; index < SEATS; index += 1) {
      followed.push(await pipeSeat(watched, `desk-${index}`, `${SESSION_PREFIX}3${index}`));
    }
    const reads = await idleReads(watched, { followed, plain: await plainSeats(watched) });
    expect(reads.followed).toBeLessThanOrEqual(reads.plain);
  });
});

describe("what a followed seat still shows", () => {
  test("a seat whose program is replaced by one in another session follows the new session's name", async () => {
    const watched = await bootWatched(cleanups);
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
    const watched = await bootWatched(cleanups);
    const { daemon } = watched;
    const sessionId = `${SESSION_PREFIX}20`;
    await claudeSeat(watched, "late", { sessionId, isBegun: false });
    await advance(daemon, IDLE_PERIODS * WATCH_MS);
    // The person types; the program draws, and only just under a period later writes the session's first lines and
    // its name, so a read most likely falls between the two.
    unwrap(await daemon.host.write({ seat: "late", bytes: "begin\r" }));
    await advance(daemon, WATCH_MS - SLICE_MS);
    await appendTo(
      transcriptOf(watched, sessionId),
      `${firstTurn(sessionId)}${customTitle("Late start", sessionId)}`,
    );
    await advance(daemon, WATCH_MS);
    expect(await isListedSoon(daemon, "work-late-start")).toBe(true);
  });
});

describe("what an idle seat follows after a lookup that could not tell", () => {
  test("a lookup made while the host could not read the seat's process heals within a minute, though the seat draws nothing", async () => {
    const watched = await bootWatched(cleanups);
    const { daemon, counted } = watched;
    const sessionId = `${SESSION_PREFIX}40`;
    const pid = await claudeSeat(watched, "steady", { sessionId, isBegun: true });
    await advance(daemon, PAST_A_MINUTE_MS);
    // The host cannot read the seat's process while another seat starts in its folder, which has every seat there
    // looked up again: that lookup can tell nothing.
    counted.unreadable.add(pid);
    unwrap(await daemon.host.spawn({ seat: "neighbour", provider: "/bin/cat", workDir: watched.workDir }));
    await advance(daemon, 2 * WATCH_MS);
    counted.unreadable.delete(pid);
    await appendTo(transcriptOf(watched, sessionId), customTitle("Healed name", sessionId));
    await advance(daemon, WITHIN_A_MINUTE_MS);
    expect(await isListedSoon(daemon, "work-healed-name")).toBe(true);
  });
});

test("a seat numbered past a taken name keeps its number once that name is free, until a person names its session again", async () => {
  const watched = await bootWatched(cleanups);
  const { daemon, workDir } = watched;
  const sessionId = `${SESSION_PREFIX}50`;
  const title = customTitle("Perf", sessionId);
  unwrap(await daemon.host.declare({ seat: "work-perf", provider: "/bin/cat", workDir }));
  await claudeSeat(watched, "builder", { sessionId, isBegun: true });
  await advance(daemon, SETTLE_PERIODS * WATCH_MS);
  await appendTo(transcriptOf(watched, sessionId), title);
  await advance(daemon, WATCH_MS);
  expect(await isListedSoon(daemon, "work-perf-2")).toBe(true);

  unwrap(await daemon.host.undeclare("work-perf"));
  await advance(daemon, SETTLE_PERIODS * WATCH_MS);
  expect(await isListedSoon(daemon, "work-perf-2")).toBe(true);

  // A caller's rename names the session too, so the person's same title after it is a new one.
  unwrap(await daemon.host.seatRename("work-perf-2", "composer"));
  await advance(daemon, SETTLE_PERIODS * WATCH_MS);
  await appendTo(transcriptOf(watched, sessionId), title);
  await advance(daemon, WATCH_MS);
  expect(await isListedSoon(daemon, "work-perf")).toBe(true);
});
