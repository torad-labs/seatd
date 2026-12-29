import { STRAY_PROGRAM, SYSTEM_SHELL_PROGRAM } from "@seatd/host/_stray-world";
import type { ContainmentMembership } from "@seatd/host/containment-membership.port";
import { createCgroupMembership } from "@seatd/host/linux/cgroup-membership.adapter";
import { createLinuxProcessFacts } from "@seatd/host/linux/process-facts.adapter";
import { createMemoryLogger } from "@seatd/host/logger.memory";
import type { Program, ScopeWorld, StartedProgram } from "#features/seats/seat-scopes.contract.ts";
import type { ScopeLaunch, SeatScopes } from "#features/seats/seat-scopes.port.ts";
import type { IdSource, TokenBytes } from "#kernel/id-source.port.ts";
import { runToText } from "./_process-runs.ts";
import { rootTagOf } from "./seat-scope-units.ts";
import { createSystemdScopeAdapter, type SystemdScopesDeps } from "./seat-scopes.adapter.ts";

/*
 * The real world the containment suites run in (.dev/plans/macos-support, milestone 04): systemd user scopes started
 * by the adapter, read by Linux's cgroup membership and process facts. Each program prints its first child's pid and
 * `ready` once it has started what it starts, so a test never sleeps a guessed time. It needs a user manager, so the
 * suites that use it register only where one answers.
 */

const HEX_RADIX = 16;
const HEX_DIGITS_PER_BYTE = 2;
const MILLIS_PER_SECOND = 1000;
/** The stop timeout the suite's scopes run under, and how much longer `systemctl stop` may take. */
const STOP_TIMEOUT_SECONDS = 1;
const STOP_CONTROL_MARGIN_MS = 4000;
/** 128 MiB, the suite's memory cap, small enough that passing it never touches the host's memory. */
const MEMORY_CAP_BYTES = "134217728";
/** Room for Bun's own threads, which count as tasks, and the forks the suite asks for under it. */
const TASKS_CAP = 64;
/** Bun alone holds some 40 to 60 MiB, so 8 more stays well under the cap and 512 passes it. */
const UNDER_MEBIBYTES = 8;
const OVER_MEBIBYTES = 512;
/** How long a process may take to be reaped once its scope ended, and how often it is looked for. */
const GONE_WAIT_MS = 3000;
const GONE_POLL_MS = 25;
/** How long the host is given to end a program past a cap. */
const HOST_ACTS_MS = 1500;
const ROOT_SUFFIX_LENGTH = 8;

const ids: IdSource = {
  uuid: () => crypto.randomUUID(),
  token: (bytes: TokenBytes) =>
    Array.from(crypto.getRandomValues(new Uint8Array(bytes)), (byte) =>
      byte.toString(HEX_RADIX).padStart(HEX_DIGITS_PER_BYTE, "0"),
    ).join(""),
};

/** How long a process started through a second scope's launch may take to arrive in it, and how often it is looked for. */
const ARRIVAL_MS = 20_000;
const ARRIVAL_LOOK_MS = 25;

/** Waits until `pid` is inside scope `id`, as a launch with a wrapper places it a moment after it starts. */
async function arrival(
  membership: ContainmentMembership,
  placed: { readonly id: string; readonly pid: number; readonly until: number },
): Promise<void> {
  if (membership.membership({ id: placed.id, leader: placed.pid }, placed.pid) === "inside") {
    return;
  }
  if (performance.now() > placed.until) {
    throw new Error(`process ${placed.pid} never arrived in ${placed.id}`);
  }
  await Bun.sleep(ARRIVAL_LOOK_MS);
  await arrival(membership, placed);
}

/** The argv of the kinds every containment's world starts alike: the stray program's, and the host's own shell. */
function sharedArgv(program: Program): readonly string[] | undefined {
  if (program.kind === "strays") {
    return [...STRAY_PROGRAM, "idle", "own-session", "orphaned"];
  }
  if (program.kind === "nests") {
    const placed = Object.entries(program.inner.env).map(([name, value]) => `${name}=${value}`);
    return [...STRAY_PROGRAM, "nested", "/usr/bin/env", ...placed, ...program.inner.argvPrefix];
  }
  if (program.kind === "forksOnStop") {
    return [...STRAY_PROGRAM, "forks-on-hangup"];
  }
  if (program.kind === "system") {
    return SYSTEM_SHELL_PROGRAM;
  }
  return undefined;
}

/** The argv each kind of program runs, after the launch's own. */
function programArgv(program: Program): readonly string[] {
  const shared = sharedArgv(program);
  if (shared !== undefined) {
    return shared;
  }
  if (program.kind === "ignoresStop") {
    return ["/bin/sh", "-c", 'trap "" HUP TERM; sleep 600 & echo $!; echo ready; wait'];
  }
  if (program.kind === "holds") {
    const script =
      "const child = Bun.spawn(['sleep', '600'], { stdout: 'ignore' }); console.log(child.pid); console.log('ready');" +
      ` globalThis.held = new Uint8Array(${program.mebibytes} * 1048576).fill(1); setInterval(() => {}, 1000000);`;
    return [process.execPath, "-e", script];
  }
  if (program.kind === "forks") {
    // Bun, so a fork the cap refuses is an error it goes on past, where a shell would stop at the first.
    const script = [
      "const started = [];",
      `for (let i = 0; i < ${program.count}; i += 1) {`,
      "try {",
      "const child = Bun.spawn(['sleep', '600'], { stdio: ['ignore', 'ignore', 'ignore'] });",
      "started.push(child.pid);",
      "} catch {}",
      "}",
      "const first = started.at(0);",
      "console.log(first);",
      "console.log('ready');",
      "setInterval(() => {}, 1000000);",
    ].join(" ");
    return [process.execPath, "-e", script];
  }
  return ["/bin/sh", "-c", "sleep 600 & echo $!; echo ready; wait"];
}

/** The lines a program printed up to its `ready`. */
async function linesUntilReady(subprocess: Bun.Subprocess<"ignore", "pipe", "ignore">): Promise<string[]> {
  const reader = subprocess.stdout.getReader();
  let seen = "";
  while (!seen.split("\n").includes("ready")) {
    const chunk = await reader.read();
    if (chunk.done) {
      throw new Error(`the scoped program ended before it was ready, having printed '${seen}'`);
    }
    seen += new TextDecoder().decode(chunk.value);
  }
  reader.releaseLock();
  return seen.split("\n");
}

function scopesOf(root: string, overrides: Partial<SystemdScopesDeps> = {}): SeatScopes {
  return createSystemdScopeAdapter({
    ids,
    logger: createMemoryLogger(),
    root: { tag: rootTagOf(root), isDefault: false },
    isUncappedAllowed: false,
    userBus: {
      xdgRuntimeDir: Bun.env.XDG_RUNTIME_DIR,
      dbusSessionBusAddress: Bun.env.DBUS_SESSION_BUS_ADDRESS,
    },
    stopTimeoutMs: STOP_TIMEOUT_SECONDS * MILLIS_PER_SECOND + STOP_CONTROL_MARGIN_MS,
    ...overrides,
  });
}

/** What a world started: each scope and the process started in it. */
type Started = { readonly scope: string; readonly subprocess: Bun.Subprocess }[];

/** Starts `program` in the launch's scope, and for `nests` waits until its child arrives in the second scope. */
async function startScoped(
  world: { readonly started: Started; readonly membership: ContainmentMembership },
  request: { readonly launch: ScopeLaunch; readonly program: Program },
): Promise<StartedProgram> {
  const { launch, program } = request;
  const subprocess = Bun.spawn([...launch.argvPrefix, ...programArgv(program)], {
    env: { ...Bun.env, ...launch.env },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "ignore",
  });
  world.started.push({ scope: launch.scope, subprocess });
  const [child, ...strays] = (await linesUntilReady(subprocess)).filter(
    (line) => line !== "" && line !== "ready",
  );
  if (program.kind === "nests") {
    world.started.push({ scope: program.inner.scope, subprocess });
    const until = performance.now() + ARRIVAL_MS;
    await arrival(world.membership, { id: program.inner.scope, pid: Number(child), until });
  }
  return { leader: subprocess.pid, child: Number(child), strays: strays.map(Number) };
}

/** A world over real scopes; `failingTools` is a folder whose systemctl fails, for the scan that cannot answer. */
function realScopeWorld(failingTools: string): ScopeWorld {
  const facts = createLinuxProcessFacts();
  const membership = createCgroupMembership();
  const run = crypto.randomUUID().slice(0, ROOT_SUFFIX_LENGTH);
  const started: Started = [];
  const isGone = async (pid: number): Promise<boolean> => {
    const deadline = performance.now() + GONE_WAIT_MS;
    while (facts.fact(pid).kind !== "absent") {
      if (performance.now() > deadline) {
        return false;
      }
      await Bun.sleep(GONE_POLL_MS);
    }
    return true;
  };
  return {
    scopes: scopesOf(`/tmp/seatd-scope-world-${run}`),
    membership,
    otherRoot: scopesOf(`/tmp/seatd-scope-world-other-${run}`),
    unanswerable: scopesOf(`/tmp/seatd-scope-world-${run}`, { binaryDirectories: [failingTools] }),
    again: () => scopesOf(`/tmp/seatd-scope-world-${run}`),
    limits: {
      memoryHigh: MEMORY_CAP_BYTES,
      memoryMax: MEMORY_CAP_BYTES,
      memorySwapMax: "0",
      tasksMax: TASKS_CAP,
      stopTimeoutSeconds: STOP_TIMEOUT_SECONDS,
    },
    underMebibytes: UNDER_MEBIBYTES,
    overMebibytes: OVER_MEBIBYTES,
    start: (launch: ScopeLaunch, program: Program): Promise<StartedProgram> =>
      startScoped({ started, membership }, { launch, program }),
    isGone,
    isRunning: async (leader: number): Promise<boolean> => {
      await Bun.sleep(HOST_ACTS_MS);
      return facts.fact(leader).kind === "known";
    },
    now: (): number => performance.now(),
    end: async (): Promise<void> => {
      await Promise.all(
        started.map(async ({ scope, subprocess }): Promise<void> => {
          await runToText(["systemctl", "--user", "kill", "--signal=SIGKILL", scope]);
          await runToText(["systemctl", "--user", "stop", scope]);
          subprocess.kill("SIGKILL");
          await subprocess.exited;
        }),
      );
    },
  };
}

export { linesUntilReady, programArgv, realScopeWorld, scopesOf };
