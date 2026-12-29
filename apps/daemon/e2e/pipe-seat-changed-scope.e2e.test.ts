import { afterEach, expect, test } from "@seatd/host/_linux-tests";
import { createMemoryLogger } from "@seatd/host/logger.memory";
import type { SeatRow } from "@seatd/protocol/verb-results-roster";
import { openStorage } from "#composition/daemon-storage.ts";
import type { TerminalStamp } from "#features/seats/episode.repository.ts";
import { parseAbsolutePath } from "#kernel/absolute-path.ts";
import { parseSeatName } from "#kernel/seat-name.ts";
import { createCleanups } from "./_cleanups.ts";
import { childEnvironment, jsonOf, LONG_TEST_TIMEOUT_MS, seatdAt } from "./_cli.ts";
import { unwrap } from "./_harness.ts";
import { bootPlainDaemon, type PlainDaemon, plainPlace, removePlace } from "./_plain-daemon.ts";
import { startOf } from "./_process-reads.ts";
import { becomes, isAlive } from "./_real-daemon.ts";

/*
 * A program run through `seatd-pipe` that moves itself out of its seat's scope into one of its own, as
 * `systemd-run --user --scope` does, on real scopes under an isolated daemon started from source. It keeps its pid, so
 * its seat runs on and says that it changed scope, under the next daemon too, keeps the exit the launcher reports, and
 * ends the program and what it started when it is killed.
 */

const PIPE_ENTRY = Bun.fileURLToPath(new URL("../../pipe/src/main.ts", import.meta.url));
const SEAT = "desk";
const EXIT_CODE = 7;
/** A program that runs until it is told to end, and then exits with that code. */
const ENDS_WHEN_TOLD = `read line; exit ${EXIT_CODE}`;
/** The daemon takes one seat, so any other spawn asks it whether the seat that has the slot is gone. */
const ONE_SEAT = Object.fromEntries([["SEATD_MAX_SEATS", "1"]]);

const cleanups = createCleanups();
afterEach(cleanups.runAll);

/** The seat's program in its own scope, the launcher that started it, and the daemon that lists it. */
interface Moved {
  readonly daemon: PlainDaemon;
  readonly launcher: Bun.Subprocess<"pipe", "pipe", "pipe">;
  readonly row: SeatRow;
}

/** Runs `script` in a scope of its own through `seatd-pipe`, until the daemon says that its seat changed scope. */
async function movedRunning(script: string): Promise<Moved> {
  const place = await plainPlace("private");
  cleanups.add(() => removePlace(place));
  const daemon = await bootPlainDaemon(place, ONE_SEAT);
  cleanups.add(() => daemon.close());
  const program = ["systemd-run", "--user", "--scope", "--quiet", "--", "/bin/sh", "-c", script];
  const launcher = Bun.spawn([process.execPath, PIPE_ENTRY, "--name", SEAT, "--", ...program], {
    cwd: place.home,
    env: childEnvironment({}, place.root),
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  cleanups.add(() => launcher.kill("SIGKILL"));
  const row = await movedRow(daemon);
  cleanups.add(() => endIfAlive(row.pid));
  return { daemon, launcher, row };
}

async function rowOf(daemon: PlainDaemon): Promise<SeatRow | undefined> {
  return unwrap(await daemon.host.list()).seats.find((seat) => seat.seat === SEAT);
}

/** The seat's row, once the daemon says that the seat changed scope. */
function movedRow(daemon: PlainDaemon): Promise<SeatRow> {
  return becomes("the seat to have changed scope", async () => {
    const seat = await rowOf(daemon);
    if (seat?.hasChangedScope === true) {
      return seat;
    }
  });
}

/** Tells the seat's program to end, and hears its launcher end with the same code. */
async function endProgram(launcher: Moved["launcher"]): Promise<void> {
  launcher.stdin.write("done\n");
  await launcher.stdin.end();
  expect(await launcher.exited).toBe(EXIT_CODE);
}

function endIfAlive(pid: number): void {
  if (isAlive(pid)) {
    process.kill(pid, "SIGKILL");
  }
}

async function untilGone(pid: number): Promise<void> {
  await becomes(`process ${pid} to end`, () => !isAlive(pid) || undefined);
}

/** How the seat's episode ended, as the daemon stored it, read once that daemon has stopped. */
async function storedEnd(daemon: PlainDaemon): Promise<TerminalStamp | undefined> {
  await becomes("the seat to leave the list", async () => (await rowOf(daemon)) === undefined || undefined);
  await daemon.close();
  await using stack = new AsyncDisposableStack();
  const storage = openStorage(
    {
      kind: "sqlite",
      databasePath: unwrap(parseAbsolutePath(`${daemon.place.root}/seatd.db`)),
      logger: createMemoryLogger(),
      now: () => Date.now(),
    },
    stack,
  );
  return storage.episodes.latestOf(unwrap(parseSeatName(SEAT)))?.terminal;
}

test(
  "a program that moved to a scope of its own keeps its seat, which says so, until its own exit, which is recorded",
  async () => {
    const { daemon, launcher, row } = await movedRunning(ENDS_WHEN_TOLD);
    expect(row).toMatchObject({ isPipe: true, hasExited: false });

    const other = await daemon.host.spawn({ seat: "other", provider: "/bin/sh", workDir: daemon.place.home });
    expect(JSON.stringify(other)).toContain("SEAT_CAPACITY_EXHAUSTED");
    expect(await rowOf(daemon)).toMatchObject({ pid: row.pid, hasExited: false, hasChangedScope: true });
    const listed = await seatdAt(daemon.place.root, ["list", "--by", "none"]);
    expect(listed.stdout).toContain("running pipe, changed scope");

    await endProgram(launcher);
    expect((await storedEnd(daemon))?.exit).toEqual({ code: EXIT_CODE, signal: undefined });
  },
  LONG_TEST_TIMEOUT_MS,
);

test(
  "the daemon after a crash takes that program as the seat's again, says that it changed scope, and records its exit",
  async () => {
    const { daemon, launcher, row } = await movedRunning(ENDS_WHEN_TOLD);
    await daemon.kill();
    const next = await bootPlainDaemon(daemon.place, ONE_SEAT);
    cleanups.add(() => next.close());
    expect(await movedRow(next)).toMatchObject({ pid: row.pid, isPipe: true, hasExited: false });

    await endProgram(launcher);
    expect((await storedEnd(next))?.exit).toEqual({ code: EXIT_CODE, signal: undefined });
  },
  LONG_TEST_TIMEOUT_MS,
);

test(
  "what that program started is the seat's still, and a kill of the seat ends both where they are",
  async () => {
    const { daemon, launcher, row } = await movedRunning("sleep 600 & echo $!; wait");
    const { value } = await launcher.stdout.getReader().read();
    const child = Number(new TextDecoder().decode(value));
    cleanups.add(() => endIfAlive(child));
    expect([row.pid, child].map(isAlive)).toEqual([true, true]);
    const check = ["seatProcessCheck", SEAT, String(child), startOf(child), "--json"];
    expect(jsonOf(await seatdAt(daemon.place.root, check)).result?.state).toBe("owned");

    unwrap(await daemon.host.kill(SEAT));
    await Promise.all([untilGone(row.pid), untilGone(child), launcher.exited]);
    expect(await storedEnd(daemon)).toMatchObject({ reason: "killed" });
  },
  LONG_TEST_TIMEOUT_MS,
);
