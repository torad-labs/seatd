import { createSeatdClient, type SeatdClient } from "../../packages/client/src/seatd-client.ts";
import { SEATD_VARIABLE } from "../../packages/protocol/src/seatd-variables.ts";

const ROOT = Bun.fileURLToPath(new URL("../..", import.meta.url)).replace(/\/$/u, "");
const WAIT_MS = 45_000;
const POLL_MS = 100;
const SPACE = /\s+/u;
const RANDOM_SUFFIX_LENGTH = 20;
const STAT_START_INDEX = 19;
const UNIFIED_PREFIX_LENGTH = 3;
const SERVICE_TIMEOUT_SECONDS = 45;

interface ScopeProofOptions {
  readonly mode: "source" | "installed";
  readonly binaries: string | undefined;
  readonly report: string;
}

async function runCommand(argv: readonly string[]): Promise<string> {
  const child = Bun.spawn([...argv], { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (code !== 0) {
    throw new Error(`${argv[0]} exited ${code}: ${stderr || stdout}`);
  }
  return stdout;
}

function waitFor<Value>(what: string, observe: () => Promise<Value | undefined>): Promise<Value> {
  const deadline = Date.now() + WAIT_MS;
  const attempt = async (): Promise<Value> => {
    requireProof(Date.now() < deadline, `Timed out waiting for ${what}`);
    const answer = await observe();
    if (answer !== undefined) {
      return answer;
    }
    await Bun.sleep(POLL_MS);
    return attempt();
  };
  return attempt();
}

function requireProof(isSatisfied: boolean, reason: string): asserts isSatisfied {
  if (!isSatisfied) {
    throw new Error(reason);
  }
}

function unwrap<Value>(
  outcome: { readonly ok: true; readonly value: Value } | { readonly ok: false; readonly error: unknown },
): Value {
  if (!outcome.ok) {
    throw new Error(JSON.stringify(outcome.error));
  }
  return outcome.value;
}

interface ScopeProofRig {
  readonly scratch: string;
  readonly state: string;
  readonly work: string;
  readonly seat: string;
  readonly holderUnit: string;
  readonly daemonUnit: string;
  readonly options: ScopeProofOptions;
  connect(): Promise<SeatdClient>;
  cli(argv: readonly string[]): Promise<string>;
  cleanup(): Promise<void>;
}

function program(options: ScopeProofOptions, name: "seatd-daemon" | "seatd-holder" | "seatd"): string[] {
  if (options.mode === "installed") {
    return [`${options.binaries}/${name}`];
  }
  const entries = {
    "seatd-daemon": "apps/feature-daemon/src/main.ts",
    "seatd-holder": "apps/terminal-holder/src/main.ts",
    seatd: "apps/cli/src/cli/seatd-entry.ts",
  };
  return ["/usr/bin/env", "bun", `${ROOT}/${entries[name]}`];
}

async function startService(rig: ScopeProofRig, name: "seatd-daemon" | "seatd-holder"): Promise<void> {
  let library = `${ROOT}/dist/libseatd_screen.so`;
  let unit = rig.daemonUnit;
  if (rig.options.mode === "installed") {
    library = `${rig.options.binaries}/libseatd_screen.so`;
  }
  if (name === "seatd-holder") {
    unit = rig.holderUnit;
  }
  const environment = [
    ["HOME", process.env.HOME ?? ""],
    ["PATH", process.env.PATH ?? "/usr/bin:/bin"],
    ["LANG", "C.UTF-8"],
    [SEATD_VARIABLE.root.current, rig.state],
    [SEATD_VARIABLE.screenEngineLibrary.current, library],
    [SEATD_VARIABLE.survivorScanTimeoutMs.current, "15000"],
  ];
  await runCommand([
    "systemd-run",
    "--user",
    "--quiet",
    "--collect",
    `--unit=${unit}`,
    "-p",
    "Type=notify",
    "-p",
    "NotifyAccess=main",
    "-p",
    "KillMode=mixed",
    "-p",
    `TimeoutStartSec=${SERVICE_TIMEOUT_SECONDS}s`,
    "-p",
    `TimeoutStopSec=${SERVICE_TIMEOUT_SECONDS}s`,
    `--working-directory=${ROOT}`,
    ...environment.map(([key, value]) => `--setenv=${key}=${value}`),
    "--",
    ...program(rig.options, name),
  ]);
}

async function ownScopeUnits(rig: ScopeProofRig): Promise<string[]> {
  const prefix = `seatd-spawn-${rig.seat}-`;
  const listing = await runCommand([
    "systemctl",
    "--user",
    "list-units",
    "--all",
    "--no-legend",
    "--plain",
    "--full",
    "--no-pager",
    `${prefix}*.scope`,
  ]);
  return listing.split("\n").flatMap((line) => {
    const [name] = line.trim().split(SPACE);
    if (name?.startsWith(prefix) === true && name.endsWith(".scope")) {
      return [name];
    }
    return [];
  });
}

async function stopOwnUnit(unit: string): Promise<void> {
  try {
    await runCommand(["systemctl", "--user", "stop", unit]);
  } catch (error) {
    const active = await runCommand(["systemctl", "--user", "list-units", "--all", "--no-legend", unit]);
    requireProof(active.trim() === "", String(error));
  }
}

async function cleanRig(rig: ScopeProofRig): Promise<void> {
  // Stop this daemon before its scopes, and the holder last. Keep going on a failed stop.
  const failures: string[] = [];
  const units = [rig.daemonUnit, ...(await ownScopeUnits(rig)), rig.holderUnit];
  await units.reduce<Promise<void>>(async (before, unit): Promise<void> => {
    await before;
    await stopOwnUnit(unit).catch((error: unknown): void => {
      failures.push(String(error));
    });
  }, Promise.resolve());
  const retained = await ownScopeUnits(rig);
  if (retained.length > 0) {
    await runCommand(["systemctl", "--user", "reset-failed", ...retained]);
  }
  requireProof((await ownScopeUnits(rig)).length === 0, "Own scope remains after cleanup");
  requireProof(failures.length === 0, failures.join("\n"));
  await runCommand(["rm", "-rf", "--", rig.scratch]);
}

async function newScopeProofRig(options: ScopeProofOptions): Promise<ScopeProofRig> {
  const scratch = (await runCommand(["mktemp", "-d", "/tmp/seatd-real-scope-XXXXXXXX"])).trim();
  // Keep the full seat name below the daemon's 32-character scope slug bound.
  const suffix = crypto.randomUUID().replaceAll("-", "").slice(0, RANDOM_SUFFIX_LENGTH);
  const state = `${scratch}/state`;
  const work = `${scratch}/work`;
  const rig: ScopeProofRig = {
    scratch,
    state,
    work,
    options,
    seat: `scope-proof-${suffix}`,
    holderUnit: `seatd-scope-proof-${suffix}-holder.service`,
    daemonUnit: `seatd-scope-proof-${suffix}-daemon.service`,
    connect: async (): Promise<SeatdClient> => {
      const token = (await Bun.file(`${state}/host.token`).text()).trim();
      return unwrap(await createSeatdClient({ socketPath: `${state}/seatd.sock`, token }));
    },
    cli: (argv: readonly string[]): Promise<string> =>
      runCommand([...program(options, "seatd"), "--root", state, "--json", ...argv]),
    cleanup: (): Promise<void> => cleanRig(rig),
  };
  try {
    await runCommand(["mkdir", "-m", "700", state, work]);
    await Bun.write(
      `${state}/harness-profiles.json`,
      JSON.stringify([
        {
          provider: "python3",
          executable: "python3",
          transcripts: { format: "dayFolders", roots: [`${work}/sessions`] },
        },
      ]),
    );
    await startService(rig, "seatd-holder");
    await startService(rig, "seatd-daemon");
    return rig;
  } catch (error) {
    await rig.cleanup();
    throw error;
  }
}

async function processRecord(
  pid: number,
): Promise<{ readonly parent: number; readonly start: string; readonly state: string }> {
  const stat = await Bun.file(`/proc/${pid}/stat`).text();
  const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
  const parent = Number(fields[1]);
  const start = fields[STAT_START_INDEX];
  const [state] = fields;
  requireProof(
    Number.isSafeInteger(parent) && start !== undefined && state !== undefined,
    "Invalid proc identity",
  );
  return { parent, start, state };
}

async function scopeOf(pid: number): Promise<string> {
  const membership = await Bun.file(`/proc/${pid}/cgroup`).text();
  const path = membership
    .trim()
    .split("\n")
    .find((line) => line.startsWith("0::"))
    ?.slice(UNIFIED_PREFIX_LENGTH);
  requireProof(path !== undefined, "Unified cgroup membership unavailable");
  return path;
}

async function servicePid(unit: string): Promise<number> {
  const pid = Number(
    (await runCommand(["systemctl", "--user", "show", unit, "--property=MainPID", "--value"])).trim(),
  );
  requireProof(Number.isSafeInteger(pid) && pid > 0, `No process in ${unit}`);
  return pid;
}

const SCOPE_PROGRAM = `${ROOT}/fixtures/systemd-scope-acceptance/program.py`;

export type { ScopeProofOptions, ScopeProofRig };
export {
  newScopeProofRig,
  processRecord,
  requireProof,
  runCommand,
  SCOPE_PROGRAM,
  scopeOf,
  servicePid,
  unwrap,
  waitFor,
};
