/**
 * What an idle fleet costs the source daemon (#112): seats that print nothing, and clients that wait on them the way
 * `seatd wait` does (an activity subscription and one opening status read). It reads the daemon's and its seat reader's CPU
 * time and read syscalls from /proc over each window, so it runs on Linux only.
 *
 *   bun scripts/bench-idle-daemon.ts [--seats N] [--named N] [--waiters N] [--warmup S] [--window S] [--windows N]
 *                                     [--profile DIR]
 *
 * `--named` of the seats run a program named `claude`, a stand-in that reads its terminal and prints nothing, so the
 * daemon follows their sessions and keeps their inboxes as it does for a real harness; the rest run `cat`. With
 * `--profile`, the daemon runs under Bun's CPU profiler and leaves its profile in DIR when it stops.
 */
import { describeFailure } from "../packages/client/src/client-failure.ts";
import type { SeatdClient } from "../packages/client/src/seatd-client.ts";
import { SEATD_VARIABLE } from "../packages/protocol/src/seatd-variables.ts";
import { withDaemon } from "./bench-fleet-daemon.ts";
import { runCommand } from "./systemd-acceptance/systemd-scope-rig.ts";

const DAEMON = Bun.fileURLToPath(new URL("../apps/daemon/src/main.ts", import.meta.url));
const SEAT_READER_FLAG = "--seat-reader";

const MS_PER_SECOND = 1000;
const PERCENT = 100;
/** Linux's USER_HZ, which /proc/<pid>/stat counts CPU time in on every architecture it runs on. */
const TICKS_PER_SECOND = 100;
const UTIME_FIELD = 13;
const STIME_FIELD = 14;
const DECIMAL = /^\d+$/u;
const SYSCR = /^syscr: (?<count>\d+)$/mu;
/** Hundredths: a CPU share is printed as a percentage to two places. */
const HUNDREDTHS = 100;
/** The fleet #112 measures: 90 seats, half of them a harness, 60 clients waiting, two minutes after a half-minute. */
const DEFAULT_SEATS = 90;
const DEFAULT_NAMED = 45;
const DEFAULT_WAITERS = 60;
const DEFAULT_WARMUP_SECONDS = 30;
const DEFAULT_WINDOW_SECONDS = 120;
const DEFAULTS: ReadonlyArray<readonly [string, number]> = [
  ["--seats", DEFAULT_SEATS],
  ["--named", DEFAULT_NAMED],
  ["--waiters", DEFAULT_WAITERS],
  ["--warmup", DEFAULT_WARMUP_SECONDS],
  ["--window", DEFAULT_WINDOW_SECONDS],
  ["--windows", 1],
];
const USAGE =
  "bun scripts/bench-idle-daemon.ts [--seats N] [--named N] [--waiters N] [--warmup S] [--window S] [--windows N] [--profile DIR]";

interface Profile {
  readonly seats: number;
  readonly named: number;
  readonly waiters: number;
  readonly warmupSeconds: number;
  readonly windowSeconds: number;
  readonly windows: number;
  readonly profileDir: string | undefined;
}

function profileOf(args: readonly string[]): Profile {
  const numbers = new Map<string, number>(DEFAULTS);
  let profileDir: string | undefined;
  for (let index = 0; index < args.length; index += 2) {
    const flag = args[index] ?? "";
    const value = args[index + 1] ?? "";
    if (flag === "--profile" && value.length > 0) {
      profileDir = value;
    } else if (numbers.has(flag) && DECIMAL.test(value)) {
      numbers.set(flag, Number(value));
    } else {
      throw new Error(USAGE);
    }
  }
  const read = (flag: string): number => numbers.get(flag) ?? 0;
  if (read("--named") > read("--seats") || read("--waiters") > read("--seats") || read("--window") === 0) {
    throw new Error(USAGE);
  }
  return {
    seats: read("--seats"),
    named: read("--named"),
    waiters: read("--waiters"),
    warmupSeconds: read("--warmup"),
    windowSeconds: read("--window"),
    windows: read("--windows"),
    profileDir,
  };
}

interface Cost {
  readonly ticks: number;
  readonly reads: number;
}

async function costOf(pid: number): Promise<Cost> {
  const stat = await Bun.file(`/proc/${pid}/stat`).text();
  // The command name may hold spaces and parentheses; the fields after it are counted from its last ')'.
  const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
  const ticks = Number(fields[UTIME_FIELD - 2]) + Number(fields[STIME_FIELD - 2]);
  const io = await Bun.file(`/proc/${pid}/io`).text();
  const reads = Number(SYSCR.exec(io)?.groups?.count ?? Number.NaN);
  return { ticks, reads };
}

/** The daemon's seat reader: its child started with the reader's flag. */
async function readerOf(daemonPid: number): Promise<number | undefined> {
  const listed = Bun.spawn(["pgrep", "-P", String(daemonPid)], { stdout: "pipe", stderr: "ignore" });
  const children = (await new Response(listed.stdout).text()).split("\n").filter((line) => line.length > 0);
  const commands = await Promise.all(children.map((child) => Bun.file(`/proc/${child}/cmdline`).text()));
  const index = commands.findIndex((command) => command.split("\0").includes(SEAT_READER_FLAG));
  if (index < 0) {
    return undefined;
  }
  return Number(children[index]);
}

async function standInHarness(home: string): Promise<string> {
  const folder = `${home}/stand-in`;
  await runCommand(["mkdir", "-p", folder]);
  const program = `${folder}/claude`;
  // Reads its terminal and prints nothing, whatever arguments its profile gives it.
  await Bun.write(program, "#!/bin/sh\nexec /bin/cat > /dev/null\n");
  await runCommand(["chmod", "755", program]);
  return program;
}

async function launch(host: SeatdClient, options: { home: string; profile: Profile }): Promise<string[]> {
  const { home, profile } = options;
  const harness = await standInHarness(home);
  const seats = Array.from({ length: profile.seats }, (_, index) => `idle-${index}`);
  // One after another, as a fleet is started: a burst of spawns is not what an idle fleet costs.
  const spawn = async (index: number): Promise<void> => {
    const seat = seats[index];
    if (seat === undefined) {
      return;
    }
    let provider = "/bin/cat";
    if (index < profile.named) {
      provider = harness;
    }
    const spawned = await host.spawn({ seat, provider, workDir: home });
    if (!spawned.ok) {
      throw new Error(`Could not launch ${seat}: ${describeFailure(spawned.error)}`);
    }
    await spawn(index + 1);
  };
  await spawn(0);
  return seats;
}

interface Waiter {
  readonly seat: string;
  readonly client: SeatdClient;
}

/**
 * One client per seat, subscribed, connected one after another as waiters arrive over time: a burst of connections
 * at once is not what an idle fleet costs, and measures the socket's backlog instead.
 */
async function subscribeWaiters(
  connect: () => Promise<SeatdClient>,
  seats: readonly string[],
): Promise<readonly Waiter[]> {
  const waiters: Waiter[] = [];
  const next = async (): Promise<void> => {
    const seat = seats[waiters.length];
    if (seat === undefined) {
      return;
    }
    const client = await connect();
    const subscribed = await client.subscribe(seat, { shouldWatchActivity: true });
    if (!subscribed.ok) {
      throw new Error(`Could not subscribe to ${seat}: ${describeFailure(subscribed.error)}`);
    }
    waiters.push({ seat, client });
    await next();
  };
  await next();
  return waiters;
}

/** One subscribed client waiting on its seat as `seatd wait` does, until the signal ends it. */
async function wait(waiter: Waiter, signal: AbortSignal): Promise<void> {
  const { seat, client } = waiter;
  signal.addEventListener("abort", () => client.close(), { once: true });
  const initial = await client.status(seat);
  if (!initial.ok) {
    throw new Error(describeFailure(initial.error));
  }
  for await (const _event of client.events()) {
    const next = await client.status(seat);
    if (!(next.ok || signal.aborted)) {
      throw new Error(describeFailure(next.error));
    }
  }
  if (!signal.aborted) {
    throw new Error("idle waiter disconnected before the window ended");
  }
}

interface WindowReport {
  readonly seats: number;
  readonly named: number;
  readonly waiters: number;
  readonly seconds: number;
  readonly daemonCpuPercent: number;
  readonly readerCpuPercent: number;
  readonly daemonReadsPerSecond: number;
  readonly readerReadsPerSecond: number;
}

/** A daemon that runs no seat reader costs nothing there. */
async function readerCostOf(pid: number | undefined): Promise<Cost> {
  if (pid === undefined) {
    return { ticks: 0, reads: 0 };
  }
  return await costOf(pid);
}

async function measureWindow(
  pids: { readonly daemon: number; readonly reader: number | undefined },
  profile: Profile,
): Promise<WindowReport> {
  const startDaemon = await costOf(pids.daemon);
  const startReader = await readerCostOf(pids.reader);
  const startedAt = performance.now();
  await Bun.sleep(profile.windowSeconds * MS_PER_SECOND);
  const endDaemon = await costOf(pids.daemon);
  const endReader = await readerCostOf(pids.reader);
  const seconds = (performance.now() - startedAt) / MS_PER_SECOND;
  const cpu = (start: Cost, end: Cost): number =>
    Math.round(((end.ticks - start.ticks) / TICKS_PER_SECOND / seconds) * PERCENT * HUNDREDTHS) / HUNDREDTHS;
  const reads = (start: Cost, end: Cost): number => Math.round((end.reads - start.reads) / seconds);
  return {
    seats: profile.seats,
    named: profile.named,
    waiters: profile.waiters,
    seconds: Math.round(seconds),
    daemonCpuPercent: cpu(startDaemon, endDaemon),
    readerCpuPercent: cpu(startReader, endReader),
    daemonReadsPerSecond: reads(startDaemon, endDaemon),
    readerReadsPerSecond: reads(startReader, endReader),
  };
}

function daemonOptionsOf(
  program: readonly string[] | undefined,
  profile: Profile,
): { readonly program?: readonly string[]; readonly settings: Readonly<Record<string, string>> } {
  // The host's default ceiling may be under the fleet asked for: the benchmark raises it to the fleet's size.
  const settings = Object.fromEntries([[SEATD_VARIABLE.maxSeats.current, String(profile.seats)]]);
  if (program === undefined) {
    return { settings };
  }
  return { program, settings };
}

async function run(profile: Profile): Promise<readonly WindowReport[]> {
  const controller = new AbortController();
  let program: readonly string[] | undefined;
  if (profile.profileDir !== undefined) {
    await runCommand(["mkdir", "-p", profile.profileDir]);
    // The daemon runs in a folder of its own, so it is given the whole path.
    const profileDir = (await runCommand(["realpath", "--", profile.profileDir])).trim();
    program = [process.execPath, "--no-env-file", "--cpu-prof", `--cpu-prof-dir=${profileDir}`, DAEMON];
  }
  const { report } = await withDaemon(
    controller.signal,
    async ({ home, pid, connect }) => {
      const host = await connect();
      const seats = await launch(host, { home, profile });
      const stopWaiting = new AbortController();
      const waiters = await subscribeWaiters(connect, seats.slice(0, profile.waiters));
      const waiting = waiters.map((waiter) => wait(waiter, stopWaiting.signal));
      try {
        await Bun.sleep(profile.warmupSeconds * MS_PER_SECOND);
        const pids = { daemon: pid, reader: await readerOf(pid) };
        const reports: WindowReport[] = [];
        const measure = async (): Promise<void> => {
          if (reports.length >= profile.windows) {
            return;
          }
          const measured = await measureWindow(pids, profile);
          console.log(JSON.stringify(measured));
          reports.push(measured);
          await measure();
        };
        await measure();
        return reports;
      } finally {
        stopWaiting.abort();
        await Promise.allSettled(waiting);
      }
    },
    daemonOptionsOf(program, profile),
  );
  return report;
}

const asked: Profile = profileOf(Bun.argv.slice(2));
const windows: readonly WindowReport[] = await run(asked);
console.log(
  "| Seats (named) | Waiters | Window s | Daemon CPU % | Reader CPU % | Daemon reads/s | Reader reads/s |",
);
console.log("|---|---|---|---|---|---|---|");
for (const row of windows) {
  console.log(
    `| ${row.seats} (${row.named}) | ${row.waiters} | ${row.seconds} | ${row.daemonCpuPercent} | ${row.readerCpuPercent} | ${row.daemonReadsPerSecond} | ${row.readerReadsPerSecond} |`,
  );
}
