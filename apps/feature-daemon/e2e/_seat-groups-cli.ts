import { expect } from "bun:test";
import type { JsonObject, JsonValue } from "@seatd/protocol/json-value.types";
import { type GroupStatusResult, readGroupStatusResult } from "@seatd/protocol/verb-group";
import { SEATD_ENTRY } from "./_cli.ts";
import { type HolderActivityRig, until } from "./_holder-activity-rig.ts";

/*
 * `seatd` commands as the seat groups e2e test runs them against its daemon, and the cgroup files the kernel keeps for
 * a seat's scope and its group's slices, read back in the units `groupStatus` answers.
 */

const CGROUP_ROOT = "/sys/fs/cgroup";
const SLEEP_SECONDS = "600";
const PERCENT = 100;
/** The IO weight a cgroup has when nothing set one, as the kernel and systemd both default it. */
const DEFAULT_IO_WEIGHT = 100;
const DIGITS = /^\d+$/u;
/** What a capability refusal, a ceiling refusal or a malformed request leaves the command exiting with. */
const REFUSED_EXIT = 4;
/** Variables that would make the command act as some other principal or root than this daemon's host. */
const SCRUBBED: ReadonlySet<string> = new Set([
  "SEATD_SEAT_TOKEN",
  "TORAD_SEAT_TOKEN",
  "SEATD_ATTACH_TOKEN",
  "TORAD_FLEET_ROOT",
]);
/** Each cap's `groupSet` flag. */
const CAP_FLAGS: ReadonlyMap<string, string> = new Map([
  ["memoryHigh", "--memory-high"],
  ["memoryMax", "--memory-max"],
  ["cpuQuota", "--cpu-quota"],
  ["tasksMax", "--tasks-max"],
  ["cpuWeight", "--cpu-weight"],
  ["ioWeight", "--io-weight"],
]);

/** Caps as `groupStatus` and the cgroup files read: each in its unit, null for none. */
type Caps = Readonly<Record<string, number | null>>;

interface CliRun {
  readonly exitCode: number;
  readonly reply: JsonObject;
  readonly stderr: string;
}

/** The commands the test runs, against the daemon of one rig. */
interface SeatGroupsCli {
  /** One `seatd --json <args>` run, with `request` as its standard input when given. */
  seatd(args: readonly string[], request?: JsonObject): Promise<CliRun>;
  /** A command that must succeed, answering its result. */
  succeeded(args: readonly string[], request?: JsonObject): Promise<JsonValue>;
  groupStatus(group: string): Promise<GroupStatusResult>;
  /** Spawns a seat that sleeps, through `seatd spawn`, placed as asked, and answers its pid. */
  spawnSleeper(seat: string, placement?: JsonObject): Promise<number>;
  /** The spawn request of a seat that sleeps, placed as asked. */
  sleeperRequest(seat: string, placement: JsonObject): JsonObject;
  /** The rows `seatd --json list` prints, one for each seat the daemon lists. */
  rows(): Promise<readonly JsonObject[]>;
  /** The names of the seats the daemon lists. */
  listed(): Promise<readonly string[]>;
  /** The folder every seat of the test works in. */
  workDir(): string;
}

function isObject(value: JsonValue | undefined): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The pid a spawn or a start answered. */
function pidOf(result: JsonValue): number {
  if (isObject(result) && typeof result.pid === "number") {
    return result.pid;
  }
  throw new Error(`no pid in ${JSON.stringify(result)}`);
}

/** The seat rows of a `list` result. */
function rowsOf(result: JsonValue): readonly JsonObject[] {
  if (!isObject(result)) {
    throw new Error(`no seats in ${JSON.stringify(result)}`);
  }
  const { seats } = result;
  if (!Array.isArray(seats)) {
    throw new Error(`no seats in ${JSON.stringify(result)}`);
  }
  return seats.filter((entry: JsonValue): entry is JsonObject => isObject(entry));
}

/** The seat names of list rows. */
function namesOf(rows: readonly JsonObject[]): readonly string[] {
  return rows.flatMap((row) => {
    if (typeof row.seat === "string") {
      return [row.seat];
    }
    return [];
  });
}

/** `groupSet`'s flags for the caps given, each written as a caller writes it. */
function capFlags(caps: Readonly<Record<string, string>>): readonly string[] {
  return Object.entries(caps).flatMap(([name, amount]) => [CAP_FLAGS.get(name) ?? `--${name}`, amount]);
}

/** The command's environment: this process's, less what would make it another principal, with the rig's root. */
function environmentOf(rig: HolderActivityRig): Record<string, string> {
  const inherited = Object.entries(Bun.env).filter(
    (entry): entry is [string, string] => entry[1] !== undefined && !SCRUBBED.has(entry[0]),
  );
  return Object.fromEntries([...inherited, ["SEATD_ROOT", `${rig.home}/state`]]);
}

function seatGroupsCli(rig: () => HolderActivityRig): SeatGroupsCli {
  const seatd = async (args: readonly string[], request?: JsonObject): Promise<CliRun> => {
    let stdin: "ignore" | Blob = "ignore";
    if (request !== undefined) {
      stdin = new Blob([JSON.stringify(request)]);
    }
    const child = Bun.spawn([process.execPath, SEATD_ENTRY, "--json", ...args], {
      env: environmentOf(rig()),
      stdin,
      stdout: "pipe",
      stderr: "pipe",
    });
    const [exitCode, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    const last = stdout.trim().split("\n").at(-1) ?? "";
    let reply: JsonObject = {};
    if (last.startsWith("{")) {
      reply = JSON.parse(last);
    }
    return { exitCode, reply, stderr };
  };
  const succeeded = async (args: readonly string[], request?: JsonObject): Promise<JsonValue> => {
    const run = await seatd(args, request);
    if (run.exitCode !== 0 || run.reply.ok !== true) {
      throw new Error(
        `seatd ${args.join(" ")} failed (${run.exitCode}): ${JSON.stringify(run.reply)} ${run.stderr}`,
      );
    }
    return run.reply.result ?? null;
  };
  const workDir = (): string => `${rig().home}/work`;
  const sleeperRequest = (seat: string, placement: JsonObject): JsonObject => ({
    seat,
    argv: ["/bin/sleep", SLEEP_SECONDS],
    workDir: workDir(),
    ...placement,
  });
  const rows = async (): Promise<readonly JsonObject[]> => rowsOf(await succeeded(["list"]));
  return {
    seatd,
    succeeded,
    groupStatus: async (group: string): Promise<GroupStatusResult> => {
      const status = readGroupStatusResult(await succeeded(["groupStatus", group]));
      if (!status.ok) {
        throw new Error(`groupStatus ${group} answered no status: ${status.error.reason}`);
      }
      return status.value;
    },
    spawnSleeper: async (seat: string, placement: JsonObject = {}): Promise<number> =>
      pidOf(await succeeded(["spawn"], sleeperRequest(seat, placement))),
    sleeperRequest,
    rows,
    listed: async (): Promise<readonly string[]> => namesOf(await rows()),
    workDir,
  };
}

/** A process's cgroup, as `/proc/<pid>/cgroup` names it under the unified hierarchy. */
async function unifiedCgroupOf(pid: number): Promise<string | undefined> {
  const line = (await Bun.file(`/proc/${pid}/cgroup`).text())
    .split("\n")
    .find((row) => row.startsWith("0::"));
  return line?.slice("0::".length);
}

/**
 * The scope of the seat a process is the first process of. It starts in its launcher's cgroup, which is this test's,
 * and moves into its own scope as `systemd-run` registers it, so this waits for the move. This test's cgroup is a seat's
 * scope too when the run is inside a seat. Nothing here is read on import: macOS, which has no `/proc`, imports this.
 */
async function cgroupOf(pid: number): Promise<string> {
  const own = await unifiedCgroupOf(process.pid);
  return await until(async () => {
    const cgroup = await unifiedCgroupOf(pid);
    if (cgroup !== own && cgroup?.split("/").at(-1)?.startsWith("seatd-spawn-") === true) {
      return cgroup;
    }
  }, `the seat scope of pid ${pid}`);
}

/** The folder of the ancestor cgroup named `unit` on a cgroup path. */
function ancestorFolder(cgroup: string, unit: string): string {
  const segments = cgroup.split("/");
  const at = segments.indexOf(unit);
  if (at === -1) {
    throw new Error(`${unit} is not an ancestor of ${cgroup}`);
  }
  return `${CGROUP_ROOT}${segments.slice(0, at + 1).join("/")}`;
}

function scopeFolder(cgroup: string): string {
  return `${CGROUP_ROOT}${cgroup}`;
}

async function cgroupFile(folder: string, name: string): Promise<string> {
  return (await Bun.file(`${folder}/${name}`).text()).trim();
}

async function cpuUsageUsec(folder: string): Promise<number> {
  const row = (await cgroupFile(folder, "cpu.stat"))
    .split("\n")
    .find((line) => line.startsWith("usage_usec "));
  return Number(row?.split(" ")[1]);
}

/**
 * A slice's IO weight: the kernel's `io.weight`, else, on a kernel built without iocost and BFQ, which has no such file
 * (Docker's machine on a Mac, where scripts/remote-check.sh may run), the weight systemd holds for the slice and would apply.
 */
async function ioWeightOf(folder: string): Promise<string> {
  if (await Bun.file(`${folder}/io.weight`).exists()) {
    return cgroupFile(folder, "io.weight");
  }
  const unit = folder.slice(folder.lastIndexOf("/") + 1);
  const shown = Bun.spawn(["systemctl", "--user", "show", "--property=IOWeight", "--value", unit], {
    stdout: "pipe",
  });
  const weight = (await new Response(shown.stdout).text()).trim();
  await shown.exited;
  if (DIGITS.test(weight)) {
    return `default ${weight}`;
  }
  return `default ${DEFAULT_IO_WEIGHT}`;
}

/** The caps a cgroup's files hold, in the units `groupStatus` answers: bytes, percent of one CPU, and counts. */
async function capsInFiles(folder: string): Promise<Caps> {
  const [high, max, cpu, pids, cpuWeight, ioWeight] = await Promise.all([
    ...["memory.high", "memory.max", "cpu.max", "pids.max", "cpu.weight"].map((name) =>
      cgroupFile(folder, name),
    ),
    ioWeightOf(folder),
  ]);
  const numberOrNone = (value: string | undefined): number | null => {
    if (value === undefined || value === "max") {
      return null;
    }
    return Number(value);
  };
  const [quota, period] = (cpu ?? "max").split(" ");
  let cpuQuota: number | null = null;
  if (quota !== "max") {
    cpuQuota = (Number(quota) * PERCENT) / Number(period);
  }
  return {
    memoryHigh: numberOrNone(high),
    memoryMax: numberOrNone(max),
    cpuQuota,
    tasksMax: numberOrNone(pids),
    cpuWeight: Number(cpuWeight),
    ioWeight: Number(ioWeight?.split("\n")[0]?.split(" ")[1]),
  };
}

/** A command refused as malformed: a group name systemd could not nest, or a cap that is not a value. */
const MALFORMED_REFUSAL: { readonly exitCode: number; readonly reply: JsonObject } = {
  exitCode: REFUSED_EXIT,
  reply: { ok: false, error: "MALFORMED" },
};

/** A command refused against a ceiling, naming the setting that raises it. */
function deniedFor(setting: string): { readonly exitCode: number; readonly reply: Record<string, unknown> } {
  return {
    exitCode: REFUSED_EXIT,
    reply: { ok: false, error: "BACKEND_DENIED", reason: expect.stringContaining(setting) },
  };
}

export type { Caps, CliRun, SeatGroupsCli };
export {
  ancestorFolder,
  capFlags,
  capsInFiles,
  cgroupFile,
  cgroupOf,
  cpuUsageUsec,
  deniedFor,
  MALFORMED_REFUSAL,
  pidOf,
  rowsOf,
  SLEEP_SECONDS,
  scopeFolder,
  seatGroupsCli,
};
