import type { SeatScopes } from "#features/seats/seat-scopes.port.ts";
import type { ScopeName } from "#kernel/scope-name.ts";
import { ran, runToText } from "./_process-runs.ts";
import {
  CHOOM_ARGUMENT_COUNT,
  LIMITS,
  newScopes,
  prepared,
  RUN,
  seatNamed,
} from "./_seat-scopes-fixtures.ts";
import type { SystemdScopesDeps } from "./seat-scopes.adapter.ts";

/** How long a real scope's survivor scan may run in these tests. */
const SCAN_TIMEOUT_MS = 5000;
const USER_MANAGER_PROBE_TIMEOUT_MS = 5000;
const STATE_WAIT_MS = 8000;
const STATE_POLL_MS = 20;

const SLEEP_FOREVER = "echo ready; exec sleep 300";
const WHITESPACE_RUN = /\s+/u;

/**
 * Runs one step of a test's setup, as making a folder or a link, and answers what it printed. A step that fails throws
 * with what it said, so a test whose setup broke names that, rather than fail later on a stand-in it lacks.
 */
async function setUpStep(argv: readonly string[]): Promise<string> {
  const { stdout, stderr, exit } = await ran(argv);
  if (exit !== 0) {
    throw new Error(`the test's setup failed: ${argv.join(" ")} exited ${exit}: ${stderr.trim()}`);
  }
  return stdout;
}

/** systemd's property names are PascalCase with runs of capitals, which the naming rule reads as keys to refuse. */
function properties(...entries: readonly (readonly [string, string])[]): Record<string, string> {
  return Object.fromEntries(entries);
}

async function showScope(scope: ScopeName, names: readonly string[]): Promise<Record<string, string>> {
  const text = await runToText([
    "systemctl",
    "--user",
    "show",
    ...names.flatMap((property) => ["-p", property]),
    scope,
  ]);
  return Object.fromEntries(
    text
      .split("\n")
      .filter((row) => row.includes("="))
      .map((row) => [row.slice(0, row.indexOf("=")), row.slice(row.indexOf("=") + 1)]),
  );
}

interface RunningSeat {
  readonly scope: ScopeName;
  readonly subprocess: Bun.Subprocess<"ignore", "pipe", "pipe">;
  readonly hasChoom: boolean;
}

async function spawnUntilReady(
  prefix: readonly string[],
  script: string,
): Promise<Bun.Subprocess<"ignore", "pipe", "pipe">> {
  const subprocess = Bun.spawn({
    cmd: [...prefix, "/bin/sh", "-c", script],
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const reader = subprocess.stdout.getReader();
  let seen = "";
  while (!seen.includes("ready")) {
    const { done, value } = await reader.read();
    if (done) {
      throw new Error(
        `the scoped process ended before it was ready: ${await new Response(subprocess.stderr).text()}`,
      );
    }
    seen += new TextDecoder().decode(value);
  }
  reader.releaseLock();
  return subprocess;
}

function messageOf(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
}

/** Starts `script` under a fresh scope and waits until it says `ready`, as a seat's shell would. */
async function startInScope(
  scopes: SeatScopes,
  options: { readonly name: string; readonly script: string },
): Promise<RunningSeat> {
  const launch = prepared(scopes, seatNamed(`itest-${RUN}-${options.name}`));
  try {
    const subprocess = await spawnUntilReady(launch.argvPrefix, options.script);
    const hasChoom = launch.argvPrefix.some((argument) => argument.endsWith("/choom"));
    return { scope: launch.scope, subprocess, hasChoom };
  } catch (error) {
    const message = messageOf(error);
    const isChoomPermissionDenied = message.includes("choom") && message.includes("Permission denied");
    if (!isChoomPermissionDenied) {
      throw error;
    }
    await runToText(["systemctl", "--user", "stop", launch.scope]);
    const fallbackLaunch = prepared(scopes, seatNamed(`itest-${RUN}-${options.name}-fallback`));
    const fallbackPrefix = fallbackLaunch.argvPrefix.slice(0, -CHOOM_ARGUMENT_COUNT);
    const subprocess = await spawnUntilReady(fallbackPrefix, options.script);
    return { scope: fallbackLaunch.scope, subprocess, hasChoom: false };
  }
}

/** Whatever a test left running under its scope is stopped, so no test leaves a scope behind. */
async function stopScope(scopes: SeatScopes, running: RunningSeat): Promise<void> {
  await runToText(["systemctl", "--user", "kill", "--signal=SIGKILL", running.scope]);
  await scopes.stop(running.scope);
  running.subprocess.kill("SIGKILL");
  await running.subprocess.exited;
}

/** A run that died half way must not leave its scopes. They are named for this run and no other. */
async function stopLeftoverScopes(): Promise<void> {
  const leftover = await runToText([
    "systemctl",
    "--user",
    "list-units",
    "--no-legend",
    "--plain",
    "--full",
    "--no-pager",
    "--type=scope",
    `seatd-spawn-itest-${RUN}-*.scope`,
  ]);
  const units = leftover.split("\n").flatMap((row) => {
    const [unit] = row.split(WHITESPACE_RUN);
    if (unit?.startsWith("seatd-spawn-itest-")) {
      return [unit];
    }
    return [];
  });
  await Promise.all(units.map((unit) => runToText(["systemctl", "--user", "stop", unit])));
}

/** Where the host keeps the program, so a link to it is a link to the real one. */
function realProgram(name: string): string {
  return Bun.which(name) ?? `/usr/bin/${name}`;
}

/** The scratch folders of one test file, each kept as it is made. */
interface ScratchFolders {
  /**
   * A folder of stand-ins for host programs, each a link to `true` or `false`. The adapter only finds
   * a program and builds a command line around it, so a link is all `prepare` needs, on any host.
   */
  folderWith(...programs: readonly (readonly [name: string, standsFor: "true" | "false"])[]): Promise<string>;
  /** A folder of links to the real programs named, and nothing else. */
  folderWithRealPrograms(...names: readonly string[]): Promise<string>;
  /**
   * Removes every folder made so far, each kept as it was made, so a folder is removed even when its stand-ins
   * failed to link, or a folder built beside it failed, and the hook that built them never learned its path.
   */
  removeAll(): Promise<void>;
}

/**
 * The scratch folders one test file makes, which it removes with `rm -rf` when a test is done, or with removeAll.
 * Each file makes its own, so one file's removeAll takes the folders that file made and no other's: Bun shares a
 * module across the test files of a run, though it runs those files one after another, and only an integration
 * file's own tests at once.
 */
function scratchFolders(): ScratchFolders {
  const made: string[] = [];
  const newFolder = async (): Promise<string> => {
    const folder = (await setUpStep(["mktemp", "-d", `/tmp/seatd-scopes-${RUN}-XXXXXX`])).trim();
    made.push(folder);
    return folder;
  };
  return {
    folderWith: async (...programs): Promise<string> => {
      const folder = await newFolder();
      await Promise.all(
        programs.map(([name, standsFor]) =>
          setUpStep(["ln", "-s", Bun.which(standsFor) ?? `/bin/${standsFor}`, `${folder}/${name}`]),
        ),
      );
      return folder;
    },
    folderWithRealPrograms: async (...names): Promise<string> => {
      const folder = await newFolder();
      await Promise.all(names.map((name) => setUpStep(["ln", "-s", realProgram(name), `${folder}/${name}`])));
      return folder;
    },
    removeAll: async (): Promise<void> => {
      const folders = made.splice(0);
      if (folders.length > 0) {
        await runToText(["rm", "-rf", "--", ...folders]);
      }
    },
  };
}

/** Writes `script` at `path` and makes it executable. */
async function installScript(path: string, script: string): Promise<void> {
  await Bun.write(path, script);
  await setUpStep(["chmod", "755", path]);
}

/**
 * Whether a real scope can be started with these overrides: the adapter finds `systemd-run`, and the
 * `systemctl` beside it reaches a user manager. The real-scope tests are left out where it cannot,
 * and the check names each one it left out (`scripts/skipped-tests.ts`).
 */
function canStartRealScopes(overrides: Partial<SystemdScopesDeps> = {}): boolean {
  const launch = newScopes({ ...overrides, isUncappedAllowed: true }).scopes.prepare(
    seatNamed("probe"),
    LIMITS,
  );
  const systemdRun = launch?.argvPrefix[0];
  if (systemdRun === undefined) {
    return false;
  }
  try {
    const systemctl = `${systemdRun.slice(0, systemdRun.lastIndexOf("/"))}/systemctl`;
    const answer = Bun.spawnSync({
      cmd: [systemctl, "--user", "show-environment"],
      stdout: "ignore",
      stderr: "ignore",
      timeout: USER_MANAGER_PROBE_TIMEOUT_MS,
    });
    return answer.exitCode === 0;
  } catch (error) {
    if (
      error instanceof Error &&
      "code" in error &&
      typeof error.code === "string" &&
      (error.code === "ENOENT" || error.code === "EACCES" || error.code === "ENOTDIR")
    ) {
      return false;
    }
    throw error;
  }
}

/** The scopes a scan found, failing the test when the scan did not answer. */
async function scopesFound(scopes: SeatScopes): Promise<readonly ScopeName[]> {
  const scan = await scopes.listSurvivors(SCAN_TIMEOUT_MS);
  if (scan.kind !== "known") {
    throw new Error("the survivor scan did not answer");
  }
  return scan.scopes;
}

/** Waits on the scope's own state, so a test never sleeps a guessed time. */
async function untilState(scope: ScopeName, state: string): Promise<void> {
  const deadline = performance.now() + STATE_WAIT_MS;
  while (performance.now() < deadline) {
    if ((await showScope(scope, ["ActiveState"])).ActiveState === state) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, STATE_POLL_MS));
  }
  throw new Error(`scope ${scope} never reached ${state}`);
}

export type { RunningSeat };
export {
  canStartRealScopes,
  installScript,
  properties,
  realProgram,
  SCAN_TIMEOUT_MS,
  SLEEP_FOREVER,
  scopesFound,
  scratchFolders,
  showScope,
  startInScope,
  stopLeftoverScopes,
  stopScope,
  untilState,
};
