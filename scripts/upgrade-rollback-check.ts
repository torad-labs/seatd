/**
 * An upgrade from a release to this tree over the release's running terminal holder, and what a rollback does once
 * the new daemon has moved the database's schema (#126). It runs each build from its source tree:
 *
 *   bun scripts/upgrade-rollback-check.ts --from DIR [--seats N]
 *
 * DIR is a checkout of the release, with its dependencies installed and its native library built. The release's
 * holder and daemon start first and launch N seats whose programs append each line they read to their own file.
 * Then, keeping the holder: the release daemon stops and this tree's daemon starts over the same root (the upgrade);
 * this tree's daemon stops and the release's starts again (the rollback); and this tree's starts once more. After
 * each step it checks that every seat still runs the process it had and that a line written to it lands once. It
 * prints a table of the steps and exits 1 if any check failed. Linux and macOS.
 */

import { createSeatdClient, type SeatdClient } from "../packages/client/src/seatd-client.ts";
import { DATABASE_SCHEMA } from "../packages/protocol/src/database-schema.ts";
import { SEATD_VARIABLE } from "../packages/protocol/src/seatd-variables.ts";
import { runCommand } from "./systemd-acceptance/systemd-scope-rig.ts";

const TRAILING_SLASH = /\/$/u;
const HERE = Bun.fileURLToPath(new URL("..", import.meta.url)).replace(TRAILING_SLASH, "");
/** How much of a log's end a failed step quotes. */
const LOG_TAIL_CHARS = 400;
/** How many of those a failed run prints of each process's log. */
const LOG_TAIL_PAGES = 40;
const HOLDER_ENTRY = "apps/terminal-holder/src/main.ts";
const DAEMON_ENTRY = "apps/feature-daemon/src/main.ts";
const HOLDER_READY = "the holder is listening";
/** The release daemon's refusal names the schema the database is at, which this tree's daemon moved it to. */
const NEWER_DATABASE = /seatd\.db is at schema (?<schema>\d+), newer than this seatd's (?<own>\d+)/u;
const DECIMAL = /^\d+$/u;
const DEFAULT_SEATS = 8;
const WAIT_MS = 20_000;
const POLL_MS = 50;
const NEWLINE = "\n";
/** The caller's root and screen library would point both builds elsewhere; a service's own variables are not theirs. */
const OMITTED_ENV: readonly string[] = [
  ...[SEATD_VARIABLE.root, SEATD_VARIABLE.screenEngineLibrary].flatMap((variable) => [
    variable.current,
    ...variable.former,
  ]),
  "INVOCATION_ID",
  "NOTIFY_SOCKET",
  "WATCHDOG_USEC",
  "WATCHDOG_PID",
];
const USAGE = "bun scripts/upgrade-rollback-check.ts --from DIR [--seats N]";

interface Run {
  readonly home: string;
  readonly root: string;
  readonly env: Record<string, string>;
  readonly from: string;
  readonly seats: number;
}

interface Step {
  readonly step: string;
  readonly isPassed: boolean;
  readonly detail: string;
}

function runOf(args: readonly string[]): Run {
  const from = args[args.indexOf("--from") + 1];
  const seatsAt = args.indexOf("--seats");
  let seats = DEFAULT_SEATS;
  if (seatsAt >= 0) {
    const value = args[seatsAt + 1] ?? "";
    if (!DECIMAL.test(value)) {
      throw new Error(USAGE);
    }
    seats = Number(value);
  }
  if (!args.includes("--from") || from === undefined || from.startsWith("--")) {
    throw new Error(USAGE);
  }
  const home = `/tmp/seatd-upgrade-check-${crypto.randomUUID()}`;
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(Bun.env)) {
    if (value !== undefined && !OMITTED_ENV.includes(key)) {
      env[key] = value;
    }
  }
  env.HOME = home;
  env[SEATD_VARIABLE.root.current] = `${home}/state`;
  return { home, root: `${home}/state`, env, from: from.replace(TRAILING_SLASH, ""), seats };
}

async function until<T>(read: () => Promise<T | undefined>, what: string): Promise<T> {
  const deadline = Date.now() + WAIT_MS;
  const attempt = async (): Promise<T> => {
    const value = await read();
    if (value !== undefined) {
      return value;
    }
    if (Date.now() > deadline) {
      throw new Error(`Timed out waiting for ${what}`);
    }
    await Bun.sleep(POLL_MS);
    return await attempt();
  };
  return await attempt();
}

function start(run: Run, tree: string, entry: string, log: string): Bun.Subprocess {
  return Bun.spawn([process.execPath, `${tree}/${entry}`], {
    cwd: tree,
    env: run.env,
    stdin: "ignore",
    stdout: "ignore",
    stderr: Bun.file(`${run.home}/${log}`),
  });
}

async function connect(run: Run, daemon: Bun.Subprocess): Promise<SeatdClient> {
  return await until(async () => {
    if (daemon.exitCode !== null) {
      throw new Error(`The daemon ended with ${daemon.exitCode}`);
    }
    const token = await textOf(`${run.root}/host.token`);
    if (token.trim().length === 0) {
      return;
    }
    const connected = await createSeatdClient({ socketPath: `${run.root}/seatd.sock`, token: token.trim() });
    if (connected.ok) {
      return connected.value;
    }
  }, "the daemon's socket");
}

function seatAt(index: number): string {
  return `upgrade-${index}`;
}

function linesFile(run: Run, seat: string): string {
  return `${run.home}/work/${seat}.lines`;
}

async function launch(run: Run, host: SeatdClient): Promise<Map<string, number>> {
  const program = 'stty -echo; while IFS= read -r line; do printf "%s\\n" "$line" >> "$1"; done';
  const seats = Array.from({ length: run.seats }, (_, index) => seatAt(index));
  const pids = await Promise.all(
    seats.map(async (seat) => {
      const spawned = await host.spawn({
        seat,
        provider: "/bin/sh",
        extraArgs: ["-c", program, "sh", linesFile(run, seat)],
        workDir: `${run.home}/work`,
      });
      if (!spawned.ok) {
        throw new Error(`Could not launch ${seat}: ${JSON.stringify(spawned.error)}`);
      }
      const status = await host.status(seat);
      return [seat, (status.ok && status.value.process?.pid) || 0] as const;
    }),
  );
  return new Map(pids);
}

/** Every seat answers with the process it had, and a line written to each lands in its file exactly once. */
async function seatsHold(
  run: Run,
  host: SeatdClient,
  expected: { pids: Map<string, number>; line: string },
): Promise<string> {
  const startedAt = performance.now();
  await Promise.all(
    [...expected.pids].map(([seat, pid]) =>
      until(async () => {
        const status = await host.status(seat);
        return (
          (status.ok && status.value.process?.pid === pid && !status.value.process.hasExited) || undefined
        );
      }, `${seat} with pid ${pid}`),
    ),
  );
  const backMs = Math.round(performance.now() - startedAt);
  await Promise.all(
    [...expected.pids.keys()].map(async (seat) => {
      const written = await host.write({ seat, bytes: `${expected.line}${NEWLINE}` });
      if (!written.ok) {
        throw new Error(`${seat} refused ${expected.line}: ${JSON.stringify(written.error)}`);
      }
      await until(async () => {
        const lines = (await textOf(linesFile(run, seat))).split(NEWLINE);
        const count = lines.filter((line) => line === expected.line).length;
        if (count > 1) {
          throw new Error(`${seat} read ${expected.line} ${count} times`);
        }
        return count === 1 || undefined;
      }, `${expected.line} in ${seat}'s file`);
    }),
  );
  return `${expected.pids.size} seats back in ${backMs} ms, same processes; one line each landed once`;
}

async function stopDaemon(host: SeatdClient | undefined, daemon: Bun.Subprocess): Promise<number> {
  host?.close();
  daemon.kill("SIGTERM");
  return await daemon.exited;
}

/** A step's checks; its failure is a failed row, never the end of the run. */
async function step(steps: Step[], name: string, body: () => Promise<string>): Promise<void> {
  try {
    steps.push({ step: name, isPassed: true, detail: await body() });
  } catch (error) {
    steps.push({ step: name, isPassed: false, detail: String(error) });
  }
}

/** A file's text, or nothing while it has not been written yet. */
async function textOf(path: string): Promise<string> {
  const file = Bun.file(path);
  if (!(await file.exists())) {
    return "";
  }
  return await file.text();
}

async function rollback(run: Run, steps: Step[]): Promise<void> {
  const release = start(run, run.from, DAEMON_ENTRY, "daemon-rollback.log");
  const ended = await Promise.race([release.exited, Bun.sleep(WAIT_MS).then(() => undefined)]);
  await step(steps, "release daemon over the moved schema", async () => {
    const log = await Bun.file(`${run.home}/daemon-rollback.log`).text();
    if (ended === undefined) {
      await stopDaemon(undefined, release);
      throw new Error("the release daemon kept running over a database it cannot read");
    }
    const refusal = NEWER_DATABASE.exec(log)?.groups;
    if (refusal === undefined) {
      throw new Error(
        `the release daemon ended ${ended} without naming the newer database: ${log.slice(-LOG_TAIL_CHARS)}`,
      );
    }
    if (Number(refusal.schema) !== DATABASE_SCHEMA) {
      throw new Error(`the database is at schema ${refusal.schema}, not this tree's ${DATABASE_SCHEMA}`);
    }
    return `refused (exit ${ended}): database at schema ${refusal.schema}, the release opens ${refusal.own}`;
  });
}

async function check(run: Run): Promise<readonly Step[]> {
  const steps: Step[] = [];
  await runCommand(["mkdir", "-m", "700", "-p", run.root, `${run.home}/work`]);
  const holder = start(run, run.from, HOLDER_ENTRY, "holder.log");
  try {
    await until(
      async () => (await textOf(`${run.home}/holder.log`)).includes(HOLDER_READY) || undefined,
      "the release's holder",
    );
    const release = start(run, run.from, DAEMON_ENTRY, "daemon-release.log");
    let host = await connect(run, release);
    const pids = await launch(run, host);
    await step(steps, "release daemon", () => seatsHold(run, host, { pids, line: "release" }));
    await stopDaemon(host, release);
    let upgraded = start(run, HERE, DAEMON_ENTRY, "daemon-upgraded.log");
    host = await connect(run, upgraded);
    await step(steps, "upgrade to this tree", () => seatsHold(run, host, { pids, line: "upgraded" }));
    await stopDaemon(host, upgraded);
    await rollback(run, steps);
    upgraded = start(run, HERE, DAEMON_ENTRY, "daemon-again.log");
    host = await connect(run, upgraded);
    await step(steps, "this tree again after the refused rollback", () =>
      seatsHold(run, host, { pids, line: "again" }),
    );
    await Promise.all([...pids.keys()].map((seat) => host.kill(seat)));
    await stopDaemon(host, upgraded);
  } finally {
    holder.kill("SIGTERM");
    await holder.exited;
  }
  return steps;
}

/** Each process's log, as a failed run leaves it, before the run's folder is removed. */
async function printLogs(run: Run): Promise<void> {
  const names = [
    "holder.log",
    "daemon-release.log",
    "daemon-upgraded.log",
    "daemon-rollback.log",
    "daemon-again.log",
  ];
  const logs = await Promise.all(
    names.map(async (name) => ({ name, text: await textOf(`${run.home}/${name}`) })),
  );
  for (const { name, text } of logs) {
    console.log(`\n--- ${name}\n${text.slice(-LOG_TAIL_CHARS * LOG_TAIL_PAGES)}`);
  }
}

const invocation = runOf(Bun.argv.slice(2));
try {
  const steps = await check(invocation);
  console.log("| Step | Result | Detail |");
  console.log("|---|---|---|");
  for (const row of steps) {
    let result = "FAIL";
    if (row.isPassed) {
      result = "pass";
    }
    console.log(`| ${row.step} | ${result} | ${row.detail} |`);
  }
  process.exitCode = Number(steps.some((row) => !row.isPassed));
  if (process.exitCode !== 0) {
    await printLogs(invocation);
  }
} finally {
  await runCommand(["rm", "-rf", "--", invocation.home]);
}
