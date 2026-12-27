import { afterEach, expect, setDefaultTimeout, test } from "@seatd/host/_seated-tests";
import type { SeatRow } from "@seatd/protocol/verb-results-roster";
import { awaitValue } from "./_awaits.ts";
import { createCleanups } from "./_cleanups.ts";
import {
  type CliOptions,
  type CliRun,
  childEnvironment,
  EXIT_BAD_INVOCATION,
  jsonOf,
  SEATD_ENTRY,
} from "./_cli.ts";
import { type BootedDaemon, unwrap } from "./_harness.ts";
import { memoryHolder, memoryHolderRig } from "./_memory-holder-rig.ts";

const PIPE_ENTRY = Bun.fileURLToPath(new URL("../../pipe/src/main.ts", import.meta.url));
const TEST_TIMEOUT_MS = 60_000;
const CLOSE_SETTLE_MS = 300;
setDefaultTimeout(TEST_TIMEOUT_MS);

const cleanups = createCleanups();
const { freshHome, bootOver } = memoryHolderRig(cleanups);
afterEach(cleanups.runAll);

async function runCli(rootDir: string, args: readonly string[], stdin?: string): Promise<CliRun> {
  let stdinSource: "ignore" | Blob = "ignore";
  let options: CliOptions = {};
  if (stdin !== undefined) {
    stdinSource = new Blob([stdin]);
    options = { stdin };
  }
  const child = Bun.spawn([process.execPath, SEATD_ENTRY, ...args], {
    env: childEnvironment(options, rootDir),
    stdin: stdinSource,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [exitCode, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  return { exitCode, stdout, stderr };
}

function resultOf(run: CliRun): Record<string, unknown> {
  expect(run.exitCode).toBe(0);
  const parsed = jsonOf(run);
  expect(parsed.ok).toBe(true);
  if (parsed.result === undefined) {
    throw new Error(`missing result in CLI reply: ${run.stdout}`);
  }
  return parsed.result;
}

function seatsOf(run: CliRun): readonly Record<string, unknown>[] {
  const { seats } = resultOf(run);
  if (!Array.isArray(seats)) {
    throw new Error(`expected seats array: ${run.stdout}`);
  }
  return seats;
}

function startPipe(
  rootDir: string,
  workDir: string,
  args: readonly string[],
): Bun.Subprocess<"pipe", "pipe", "pipe"> {
  const child = Bun.spawn([process.execPath, PIPE_ENTRY, ...args], {
    cwd: workDir,
    env: childEnvironment({}, rootDir),
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  cleanups.add(() => {
    child.kill();
  });
  return child;
}

function waitForPipeSeat(daemon: BootedDaemon, seat: string): Promise<SeatRow> {
  return awaitValue(
    daemon,
    async () => {
      const row = unwrap(await daemon.host.list()).seats.find((entry) => entry.seat === seat);
      if (row?.pid !== undefined && row.pid > 0) {
        return row;
      }
    },
    { what: `pipe seat ${seat} running` },
  );
}

async function seedClassifiedSeats(
  rootDir: string,
  workDir: string,
  daemon: BootedDaemon,
): Promise<Bun.Subprocess<"pipe", "pipe", "pipe">> {
  const interactiveSpawn = await runCli(
    rootDir,
    ["spawn", "--json"],
    JSON.stringify({ seat: "human-1", provider: "claude" }),
  );
  expect(interactiveSpawn.exitCode).toBe(0);

  const workerSpawn = await runCli(
    rootDir,
    ["spawn", "--json", "--kind", "worker", "--ephemeral", "--tag", "run=r-1", "--tag", "role=reviewer"],
    JSON.stringify({ seat: "term-worker", provider: "claude", kind: "interactive", tags: { base: "kept" } }),
  );
  expect(workerSpawn.exitCode).toBe(0);

  const pipeChild = startPipe(rootDir, workDir, [
    "--name",
    "pipe-worker",
    "--kind",
    "worker",
    "--ephemeral",
    "--tag",
    "run=r-2",
    "--tag",
    "note=a=b",
    "--",
    "/bin/sh",
    "-c",
    "read line",
  ]);
  await waitForPipeSeat(daemon, "pipe-worker");
  return pipeChild;
}

async function verifySurfacesAndFilters(rootDir: string): Promise<void> {
  const allRows = seatsOf(await runCli(rootDir, ["list", "--json"]));
  expect(allRows.find((row) => row.seat === "human-1")).toMatchObject({
    kind: "interactive",
    ephemeral: false,
    tags: {},
  });
  expect(allRows.find((row) => row.seat === "term-worker")).toMatchObject({
    kind: "worker",
    ephemeral: true,
    tags: { base: "kept", run: "r-1", role: "reviewer" },
  });
  expect(allRows.find((row) => row.seat === "pipe-worker")).toMatchObject({
    kind: "worker",
    ephemeral: true,
    tags: { run: "r-2", note: "a=b" },
  });

  expect(
    seatsOf(await runCli(rootDir, ["list", "--kind", "interactive", "--json"])).map((r) => r.seat),
  ).toEqual(["human-1"]);
  expect(
    seatsOf(await runCli(rootDir, ["list", "--kind", "worker", "--json"]))
      .map((r) => String(r.seat))
      .sort(),
  ).toEqual(["pipe-worker", "term-worker"]);
  expect(
    seatsOf(await runCli(rootDir, ["list", "--exclude-ephemeral", "--json"])).map((r) => r.seat),
  ).toEqual(["human-1"]);
  expect(resultOf(await runCli(rootDir, ["status", "term-worker", "--json"]))).toMatchObject({
    kind: "worker",
    ephemeral: true,
    tags: { base: "kept", run: "r-1", role: "reviewer" },
  });
  expect(resultOf(await runCli(rootDir, ["seat-info", "pipe-worker", "--json"]))).toMatchObject({
    kind: "worker",
    ephemeral: true,
    tags: { run: "r-2", note: "a=b" },
  });
}

async function verifyValidationFailures(rootDir: string): Promise<void> {
  expect((await runCli(rootDir, ["spawn", "--kind", "batch"], "{}")).exitCode).toBe(EXIT_BAD_INVOCATION);
  expect((await runCli(rootDir, ["spawn", "--tag", "noequals"], "{}")).exitCode).toBe(EXIT_BAD_INVOCATION);
  expect((await runCli(rootDir, ["list", "--kind", "batch", "--json"])).exitCode).toBe(EXIT_BAD_INVOCATION);
  const badPipe = Bun.spawn([process.execPath, PIPE_ENTRY, "--kind", "batch", "--", "/bin/sh"], {
    stdout: "pipe",
    stderr: "pipe",
  });
  expect(await badPipe.exited).toBe(EXIT_BAD_INVOCATION);
}

test("spawn, seatd-pipe, list filters, status, seat-info, validation, and daemon restart preserve classification", async () => {
  const home = await freshHome();
  const holder = memoryHolder();
  const first = await bootOver(home, holder);
  const workDir = `${home.dir}/work`;
  await Bun.spawn(["mkdir", "-p", workDir]).exited;

  const pipeChild = await seedClassifiedSeats(home.rootDir, workDir, first);
  await verifySurfacesAndFilters(home.rootDir);
  await verifyValidationFailures(home.rootDir);

  await Bun.sleep(CLOSE_SETTLE_MS);
  expect(await first.stop()).toBe(0);
  const second = await bootOver(home, holder);
  await waitForPipeSeat(second, "pipe-worker");

  const afterRestart = seatsOf(await runCli(home.rootDir, ["list", "--json"]));
  expect(afterRestart.find((row) => row.seat === "term-worker")).toMatchObject({
    kind: "worker",
    ephemeral: true,
    tags: { base: "kept", run: "r-1", role: "reviewer" },
  });
  expect(afterRestart.find((row) => row.seat === "pipe-worker")).toMatchObject({
    kind: "worker",
    ephemeral: true,
    tags: { run: "r-2", note: "a=b" },
  });
  expect(resultOf(await runCli(home.rootDir, ["status", "term-worker", "--json"]))).toMatchObject({
    kind: "worker",
    ephemeral: true,
    tags: { base: "kept", run: "r-1", role: "reviewer" },
  });
  await pipeChild.stdin.end();
  await pipeChild.exited;
});
