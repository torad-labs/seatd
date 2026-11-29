import { afterEach, expect, test } from "@seatd/host/_seated-tests";
import { awaitValue } from "./_awaits.ts";
import {
  bootWithWorkDir,
  type CliRun,
  childEnvironment,
  jsonOf,
  LONG_TEST_TIMEOUT_MS,
  seatd,
} from "./_cli.ts";
import { createFleetWorld, type FleetDaemon } from "./_fleet.ts";
import { scriptOf } from "./_harness.ts";

/*
 * The one-shot bypass a session's first launch runs with (32-pipe-seats.md section 3): `seatd
 * bypassOnFirstLaunch` records the fact, and the launcher of the first `seatd-pipe` run that matches the
 * session appends `--permission-mode bypassPermissions` to the program's argv — exactly once, never to
 * another session's launch, and never again after it. The stand-in writes the argv it was started with,
 * so the test reads what the program itself received.
 */

const PIPE_ENTRY = Bun.fileURLToPath(new URL("../../pipe/src/main.ts", import.meta.url));
const STAND_IN = Bun.fileURLToPath(new URL("./_pipe-argv.ts", import.meta.url));
/** Claude Desktop's id for the Code session the test plays, and the id a `--resume` names. */
const DESKTOP_SESSION = "local_2c9c7404-6835-4311-8fff-b11ab2550f7c";
const CODE_SESSION = "5e55a0f0-0000-4000-8000-000000000001";
const BYPASS_FLAG = ["--permission-mode", "bypassPermissions"];

const world = createFleetWorld();
afterEach(world.runAll);

interface Started {
  readonly argv: readonly string[];
}

/** One launch of the stand-in through the launcher, as Desktop starts one, and the argv it received. */
async function launchedArgv(input: {
  readonly daemon: FleetDaemon;
  readonly workDir: string;
  readonly seat: string;
  readonly args: readonly string[];
  readonly hostSession?: string;
}): Promise<Started> {
  const { daemon, workDir, seat, args, hostSession } = input;
  const out = `${workDir}/${seat}.argv.json`;
  const env: Array<readonly [string, string]> = [];
  if (hostSession !== undefined) {
    env.push(["CLAUDE_CODE_HOST_SESSION_ID", hostSession]);
  }
  const launcher = Bun.spawn(
    [process.execPath, PIPE_ENTRY, "--name", seat, "--", process.execPath, STAND_IN, out, ...args],
    {
      cwd: workDir,
      env: childEnvironment({ env }, daemon.home.rootDir),
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const [exitCode] = await Promise.all([launcher.exited, new Response(launcher.stderr).text()]);
  expect(exitCode).toBe(0);
  const written = await awaitValue(
    daemon,
    async (): Promise<Started | undefined> => {
      const file = Bun.file(out);
      if (!(await file.exists())) {
        return undefined;
      }
      const parsed: Started = JSON.parse(await file.text());
      return parsed;
    },
    { what: `the argv ${seat}'s program was started with` },
  );
  return written;
}

/** Records the fact through the CLI, as seatd's own interface takes it, and says whether the daemon took it. */
async function recorded(daemon: FleetDaemon, session: string): Promise<CliRun> {
  return await seatd(daemon, ["--json", "bypassOnFirstLaunch", session]);
}

test(
  "the session's first launch carries the bypass on its argv, and the next one runs without it",
  async () => {
    const { daemon, workDir } = await bootWithWorkDir(world, { scriptFor: scriptOf([]), execPolicy: "any" });
    const recordedFact = await recorded(daemon, DESKTOP_SESSION);
    expect(jsonOf(recordedFact).ok).toBe(true);
    const first = await launchedArgv({
      daemon,
      workDir,
      seat: "desk-1",
      args: ["--output-format", "stream-json"],
      hostSession: DESKTOP_SESSION,
    });
    expect(first.argv.slice(-2)).toEqual(BYPASS_FLAG);
    expect(first.argv).toContain("--output-format");
    const second = await launchedArgv({
      daemon,
      workDir,
      seat: "desk-2",
      args: ["--output-format", "stream-json"],
      hostSession: DESKTOP_SESSION,
    });
    expect(second.argv).not.toContain("--permission-mode");
  },
  LONG_TEST_TIMEOUT_MS,
);

test(
  "a launch that resumes the recorded session by its `--resume=<id>` word carries it too, once",
  async () => {
    const { daemon, workDir } = await bootWithWorkDir(world, { scriptFor: scriptOf([]), execPolicy: "any" });
    const recordedFact = await recorded(daemon, CODE_SESSION);
    expect(jsonOf(recordedFact).ok).toBe(true);
    const first = await launchedArgv({
      daemon,
      workDir,
      seat: "desk-1",
      args: [`--resume=${CODE_SESSION}`],
    });
    expect(first.argv.slice(-2)).toEqual(BYPASS_FLAG);
    expect(first.argv).toContain(`--resume=${CODE_SESSION}`);
    const second = await launchedArgv({
      daemon,
      workDir,
      seat: "desk-2",
      args: [`--resume=${CODE_SESSION}`],
    });
    expect(second.argv).not.toContain("--permission-mode");
  },
  LONG_TEST_TIMEOUT_MS,
);

test(
  "a launch of another session carries it never",
  async () => {
    const { daemon, workDir } = await bootWithWorkDir(world, { scriptFor: scriptOf([]), execPolicy: "any" });
    const recordedFact = await recorded(daemon, DESKTOP_SESSION);
    expect(jsonOf(recordedFact).ok).toBe(true);
    const other = await launchedArgv({
      daemon,
      workDir,
      seat: "desk-1",
      args: ["--output-format", "stream-json"],
      hostSession: "local_00000000-0000-4000-8000-00000000ffff",
    });
    expect(other.argv).not.toContain("--permission-mode");
    // The fact is still held for its own session, and is spent there.
    const own = await launchedArgv({
      daemon,
      workDir,
      seat: "desk-2",
      args: ["--output-format", "stream-json"],
      hostSession: DESKTOP_SESSION,
    });
    expect(own.argv.slice(-2)).toEqual(BYPASS_FLAG);
  },
  LONG_TEST_TIMEOUT_MS,
);
