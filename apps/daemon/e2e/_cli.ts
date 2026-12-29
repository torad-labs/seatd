import { isJsonObjectValue } from "@seatd/protocol/field-readers";
import type { JsonValue } from "@seatd/protocol/json-value.types";
import type { AbsolutePath } from "#kernel/absolute-path.ts";
import type { FleetBootOptions, FleetDaemon, FleetWorld } from "./_fleet.ts";
import { type DaemonHome, drive, unwrap } from "./_harness.ts";
import { objectOf, textFieldOf } from "./_json-reading.ts";

/**
 * `seatd <command>` as a subprocess over a booted daemon. The CLI runs the way the fleet runs it: its own
 * process, `TORAD_FLEET_ROOT` pointed at the test home, the host token read from `host.token` beside the
 * socket, one short connection per run. Only the PTY is a fake. Sim seats play a script, and a recording
 * launcher around them keeps every start's spec, every byte typed into a seat and every signal sent.
 *
 * The daemon runs in this process under a manual clock, so a command that waits on the daemon's time (a
 * stop, a restart, `sendMessage --wait`) is run under `drive`, which advances that clock while the
 * subprocess works.
 */

const SEATD_ENTRY = Bun.fileURLToPath(new URL("../../cli/src/cli/seatd-entry.ts", import.meta.url));
const PIPE_ENTRY = Bun.fileURLToPath(new URL("../../pipe/src/main.ts", import.meta.url));
const ATTACH_ENTRY = Bun.fileURLToPath(new URL("../../cli/src/main.ts", import.meta.url));

/** Variables that would make the CLI act as some other principal than the test intends. */
const SCRUBBED_VARIABLES = new Set([
  "SEATD_SEAT_TOKEN",
  "TORAD_SEAT_TOKEN",
  "SEATD_ATTACH_TOKEN",
  "TORAD_ATTACH_TOKEN",
  "SEATD_ROOT",
  "TORAD_FLEET_ROOT",
  "SEATD_SEAT",
  "TORAD_SEAT",
  "CLAUDE_CONFIG_DIR",
  "CODEX_HOME",
  // Claude Desktop's id for the Code session a launcher runs for, which a test run from such a session inherits.
  "CLAUDE_CODE_HOST_SESSION_ID",
  // The locale picks the CLI's marks, so it is pinned below, as a person's shell gives one.
  "LC_ALL",
  "LC_CTYPE",
  "SEATD_ASCII",
]);

interface CliRun {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

/** A subprocess under way: what it will have printed when it ends, and a way to kill it first. */
interface RunningCli {
  kill(): void;
  readonly run: Promise<CliRun>;
}

interface CliOptions {
  /** Text piped to the command's standard input. Absent, standard input is empty. */
  readonly stdin?: string;
  /** Extra environment: name and value pairs. */
  readonly env?: ReadonlyArray<readonly [string, string]>;
  /** The root the command is told to use. Default: the daemon's own. */
  readonly root?: string;
}

/**
 * The environment a subprocess gets: this process's, minus anything that picks a principal or the CLI's marks,
 * plus a UTF-8 locale, so the CLI marks what it did with ✓ on every machine, and the root. `defaultRoot`, the test's own
 * folder, is its state folder too, so the streams `seatd-pipe` keeps go when the test's folder does.
 */
function childEnvironment(options: CliOptions, defaultRoot: string): Record<string, string> {
  const inherited = Object.entries(Bun.env).filter(
    (entry): entry is [string, string] => entry[1] !== undefined && !SCRUBBED_VARIABLES.has(entry[0]),
  );
  return Object.fromEntries([
    ...inherited,
    ["LANG", "C.UTF-8"],
    ["TORAD_FLEET_ROOT", options.root ?? defaultRoot],
    ["XDG_STATE_HOME", defaultRoot],
    ...(options.env ?? []),
  ]);
}

function stdinOf(text: string | undefined): "ignore" | Blob {
  if (text === undefined) {
    return "ignore";
  }
  return new Blob([text]);
}

/** Starts a subprocess. */
function spawnCli(input: {
  readonly entry: string;
  readonly args: readonly string[];
  readonly rootDir: string;
  readonly options: CliOptions;
}): RunningCli {
  const child = Bun.spawn([process.execPath, input.entry, ...input.args], {
    env: childEnvironment(input.options, input.rootDir),
    stdin: stdinOf(input.options.stdin),
    stdout: "pipe",
    stderr: "pipe",
  });
  const run = Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]).then(([exitCode, stdout, stderr]) => ({ exitCode, stdout, stderr }));
  return { kill: (): void => child.kill("SIGKILL"), run };
}

/** A `seatd` run against the daemon that the test can kill, as a program that waits and is killed would be. */
function startSeatd(daemon: FleetDaemon, args: readonly string[], options: CliOptions = {}): RunningCli {
  return spawnCli({
    entry: SEATD_ENTRY,
    args,
    rootDir: daemon.home.rootDir,
    options: {
      ...options,
      env: [...Object.entries(daemon.root.config.seatEnv), ...(options.env ?? [])],
    },
  });
}

/** One `seatd` run against the daemon. Use for commands that do not wait on the daemon's clock. */
function seatd(daemon: FleetDaemon, args: readonly string[], options: CliOptions = {}): Promise<CliRun> {
  return startSeatd(daemon, args, options).run;
}

/** One `seatd` run with the daemon's manual clock driven until the command ends. */
function seatdDriven(
  daemon: FleetDaemon,
  args: readonly string[],
  options: CliOptions = {},
): Promise<CliRun> {
  return drive(daemon.root, seatd(daemon, args, options));
}

/** One `seatd` run with no daemon at all: the root is wherever the test says. */
function seatdAt(rootDir: string, args: readonly string[], options: CliOptions = {}): Promise<CliRun> {
  return spawnCli({ entry: SEATD_ENTRY, args, rootDir, options }).run;
}

/** One `seatd-attach` run with no daemon at all. */
function seatdAttachAt(rootDir: string, args: readonly string[]): Promise<CliRun> {
  return spawnCli({ entry: ATTACH_ENTRY, args, rootDir, options: {} }).run;
}

/** What `--json` printed, as parsed and not yet checked: each test says what it expects of it. */
interface JsonReply {
  readonly ok: unknown;
  readonly command: string | null;
  readonly result?: Record<string, unknown> | undefined;
  readonly error?: string | undefined;
  readonly reason?: string | undefined;
}

function recordOrUndefined(value: JsonValue | undefined): Record<string, unknown> | undefined {
  if (isJsonObjectValue(value)) {
    return value;
  }
  return undefined;
}

/** The one JSON line a `--json` run printed. */
function jsonOf(run: CliRun): JsonReply {
  const lines = run.stdout.trim().split("\n");
  if (lines.length !== 1) {
    throw new Error(`expected one JSON line on stdout, got ${lines.length}: ${JSON.stringify(run.stdout)}`);
  }
  const parsed = objectOf(lines[0] ?? "");
  return {
    ok: parsed.ok,
    command: textFieldOf(parsed, "command") ?? null,
    result: recordOrUndefined(parsed.result),
    error: textFieldOf(parsed, "error"),
    reason: textFieldOf(parsed, "reason"),
  };
}

interface DeclareOptions {
  readonly workDir: string;
  /** What follows the declaration's own flags. */
  readonly extra: readonly string[];
}

/** The arguments of `seatd declare` for the claude seat `seat` in the folder, then the extra ones. */
function declareArgs(seat: string, options: DeclareOptions): string[] {
  return ["declare", seat, "--provider", "claude", "--work-dir", options.workDir, ...options.extra];
}

/** The flags that give `start` its own provider and folder. */
function providerFlags(workDir: string): string[] {
  return ["--provider", "claude", "--work-dir", workDir];
}

async function isSeatAlive(daemon: FleetDaemon, seat: string): Promise<boolean> {
  return unwrap(await daemon.host.alive(seat)).isAlive;
}

/** Declares and starts a Claude seat through the host client, for tests about something other than that. */
async function startSeat(daemon: FleetDaemon, workDir: string): Promise<string> {
  unwrap(await daemon.host.declare({ seat: "builder-a", provider: "claude", workDir }));
  return unwrap(await daemon.host.start({ seat: "builder-a" })).token;
}

const CLI_FIRST_SIM_PID = 920_000_000;
/** What the CLI exits with: a command that was used wrongly, one that named a seat the daemon does not know, one the daemon refused or that failed, and a delivery that was not confirmed. */
const EXIT_BAD_INVOCATION = 2;
const EXIT_UNKNOWN_SEAT = 3;
const EXIT_FAILED = 4;
const EXIT_NOT_CONFIRMED = 5;
/** A token is 32 random bytes, which is 64 hex digits. */
const TOKEN_HEX_LENGTH = 64;
const TOKEN_SHAPE = /[0-9a-f]{64}/u;
/** How long a test that runs the CLI against a daemon has before it is given up on, beside the fleet's two. */
const LONG_TEST_TIMEOUT_MS = 90_000;
/** A root no daemon was ever started under. */
const NO_DAEMON_ROOT = "/tmp/seatd-cli-e2e-no-daemon";

/** Boots a daemon over the home, its sim seats numbered from the CLI tests' own first pid. */
function bootCli(world: FleetWorld, home: DaemonHome, options: FleetBootOptions): Promise<FleetDaemon> {
  return world.boot(home, { ...options, firstPid: CLI_FIRST_SIM_PID });
}

interface CliScene {
  readonly daemon: FleetDaemon;
  readonly workDir: string;
  readonly transcriptHome: AbsolutePath;
}

/** A daemon with one folder to work in, which is what most tests want. */
async function bootWithWorkDir(
  world: FleetWorld,
  options: Omit<FleetBootOptions, "transcriptHomeDir" | "firstPid">,
): Promise<CliScene> {
  const { home, workDir, transcriptHome } = await world.newScene();
  const daemon = await bootCli(world, home, { ...options, transcriptHomeDir: transcriptHome });
  return { daemon, workDir, transcriptHome };
}

export type { CliOptions, CliRun, CliScene, JsonReply };
export {
  bootCli,
  bootWithWorkDir,
  CLI_FIRST_SIM_PID,
  childEnvironment,
  declareArgs,
  EXIT_BAD_INVOCATION,
  EXIT_FAILED,
  EXIT_NOT_CONFIRMED,
  EXIT_UNKNOWN_SEAT,
  isSeatAlive,
  jsonOf,
  LONG_TEST_TIMEOUT_MS,
  NO_DAEMON_ROOT,
  PIPE_ENTRY,
  providerFlags,
  SEATD_ENTRY,
  seatd,
  seatdAt,
  seatdAttachAt,
  seatdDriven,
  spawnCli,
  startSeat,
  startSeatd,
  TOKEN_HEX_LENGTH,
  TOKEN_SHAPE,
};
