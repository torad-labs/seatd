import { ofThisPlatform } from "@seatd/host/_platform-tests";
import { linesUntilReady, STRAY_PROGRAM, SYSTEM_SHELL_PROGRAM } from "@seatd/host/_stray-world";
import type { ContainmentMembership } from "@seatd/host/containment-membership.port";
import { createDarwinProcessFacts } from "@seatd/host/darwin/process-facts.adapter";
import { createLinuxProcessFacts } from "@seatd/host/linux/process-facts.adapter";
import { createProcessSignals } from "@seatd/host/posix/process-signals.adapter";
import type { ProcessFacts, Read } from "@seatd/host/process-facts.port";
import type { ExactProcess, PidOnly } from "@seatd/host/process-signals.port";
import { parseProcessStart } from "@seatd/host/process-start";
import { SCOPE_VARIABLES } from "@seatd/host/scope-variables";
import { createSessionMembership, sweep } from "@seatd/host/session-membership";
import type { SeatSignal } from "#features/seats/seat.types.ts";
import type { PidControl, PidIdentity, PidPresence } from "#features/seats/seat-pipe.port.ts";
import type { Program, ScopeWorld, StartedProgram } from "#features/seats/seat-scopes.contract.ts";
import type { ScopeLaunch, SeatScopes } from "#features/seats/seat-scopes.port.ts";
import type { IdSource, TokenBytes } from "#kernel/id-source.port.ts";
import { createMemoryLogger } from "#kernel/logger.memory.ts";
import { createSessionScopes } from "./seat-scopes.adapter.ts";

/*
 * The real world session containment's suites run in (.dev/plans/macos-support, milestone 10): processes started with
 * a launch's variables, read through this platform's ProcessFacts and ended by real signals. Its programs are Bun,
 * never a system binary, except the one that asks for the host's own shell, since macOS hides a platform binary's
 * environment. It holds nothing platform-bound, so the suites run on Linux in the ordinary check and on a Mac.
 */

const HEX_RADIX = 16;
const HEX_DIGITS_PER_BYTE = 2;
const RUN_LENGTH = 8;
const ROOT_TAG_HEX = 8;
/** The suite's stop timeout, and how long a stop of the suite's waits for its hangup. */
const STOP_TIMEOUT_SECONDS = 1;
const MILLIS_PER_SECOND = 1000;
/** No cap is held, so these only fill the suite's limits; its cap cases state nothing here. */
const MEMORY_CAP_BYTES = "134217728";
const TASKS_CAP = 64;
const UNDER_MEBIBYTES = 8;
const OVER_MEBIBYTES = 512;
/** How long a process may take to be reaped once signalled, and how often it is looked for. */
const GONE_WAIT_MS = 3000;
const GONE_POLL_MS = 25;
/** How long the host is given to act before a program is asked whether it runs. */
const HOST_ACTS_MS = 1500;
/** A world's last sweep of what it started, past any one test's processes. */
const SWEEP_PROCESSES = 4096;

const ids: IdSource = {
  uuid: () => crypto.randomUUID(),
  token: (bytes: TokenBytes) =>
    Array.from(crypto.getRandomValues(new Uint8Array(bytes)), (byte) =>
      byte.toString(HEX_RADIX).padStart(HEX_DIGITS_PER_BYTE, "0"),
    ).join(""),
};

const factsOfThisPlatform: () => ProcessFacts = ofThisPlatform<() => ProcessFacts>({
  linux: createLinuxProcessFacts,
  darwin: createDarwinProcessFacts,
});
/** This host's processes, read once per run as the daemon reads them. */
const hostFacts: ProcessFacts = factsOfThisPlatform();

/** The runner's environment less any placement it carries, with a launch's variables laid over. */
function environmentWith(variables: Readonly<Record<string, string>>): Record<string, string | undefined> {
  const base: Record<string, string | undefined> = { ...Bun.env };
  for (const name of SCOPE_VARIABLES) {
    delete base[name];
  }
  return { ...base, ...variables };
}

function errorCodeOf(error: unknown): string | undefined {
  if (typeof error === "object" && error !== null && "code" in error && typeof error.code === "string") {
    return error.code;
  }
  return undefined;
}

/** One life of a pid as the host's signals name it, or its pid alone where the start is not one the host gives. */
function lifeNamed(target: PidIdentity | PidOnly): ExactProcess | PidOnly {
  const start = parseProcessStart(target.start ?? "");
  if (start === undefined) {
    return { pid: target.pid };
  }
  return { pid: target.pid, start };
}

/** Signals by pid, bound to the start read when the seat began, over the host's own process signals. */
function pidsOver(facts: ProcessFacts): PidControl {
  const signals = createProcessSignals({ facts });
  return {
    startOf: (pid: number): Promise<string | undefined> => {
      const life = signals.lifeOf(pid);
      if (life.kind !== "known") {
        return Promise.resolve(undefined);
      }
      return Promise.resolve(life.value.start);
    },
    presenceOf: (target: PidIdentity | PidOnly): Promise<PidPresence> =>
      Promise.resolve(signals.presenceOf(lifeNamed(target))),
    signal: (target: PidIdentity, signal: SeatSignal): Promise<void> => {
      const life = lifeNamed(target);
      if (life.start !== undefined) {
        signals.signal(life, signal);
      }
      return Promise.resolve();
    },
  };
}

/** A tag for a root of the world's, as a daemon's root's tag is: `r` and eight hex digits of its path's digest. */
function tagOf(root: string): string {
  return `r${new Bun.CryptoHasher("sha256").update(root).digest("hex").slice(0, ROOT_TAG_HEX)}`;
}

/** Session scopes for a root of this run, over `facts`. */
function sessionScopesOf(root: string, facts: ProcessFacts = hostFacts): SeatScopes {
  return createSessionScopes({
    facts,
    pids: pidsOver(facts),
    ids,
    logger: createMemoryLogger(),
    root: { tag: tagOf(root), isDefault: false },
    stopTimeoutMs: STOP_TIMEOUT_SECONDS * MILLIS_PER_SECOND,
    ownProcesses: () => [{ pid: process.pid }],
  });
}

/** Bun holding `mebibytes` it has written to, with one child, writing the child's pid and `ready`. */
function holding(mebibytes: number): readonly string[] {
  const script =
    "const child = Bun.spawn([process.execPath, '--eval', 'setInterval(() => {}, 1000000)'], { stdout: 'ignore' });" +
    ` globalThis.held = new Uint8Array(${mebibytes} * 1048576).fill(1); console.log(child.pid); console.log('ready');` +
    " setInterval(() => {}, 1000000);";
  return [process.execPath, "--eval", script];
}

/** The argv each kind of program runs, after the launch's own. */
function programArgv(program: Program): readonly string[] {
  if (program.kind === "holds") {
    return holding(program.mebibytes);
  }
  if (program.kind === "ignoresStop") {
    return [...STRAY_PROGRAM, "ignores-stop"];
  }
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
  // The cap cases state nothing where no cap is held, so a program that forks is an idle one here.
  return [...STRAY_PROGRAM, "idle"];
}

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

/** What a world started: each program, the pids they wrote, and the scopes they ran in, all ended at its end. */
interface Started {
  readonly subprocesses: Bun.Subprocess[];
  readonly pids: number[];
  readonly scopes: Set<string>;
}

/** Starts `argv` in the launch, keeping it for the world's end, and answers its leader and what it wrote. */
async function startIn(
  started: Started,
  request: { readonly launch: ScopeLaunch; readonly argv: readonly string[] },
): Promise<StartedProgram> {
  const { launch } = request;
  const subprocess = Bun.spawn([...launch.argvPrefix, ...request.argv], {
    env: environmentWith(launch.env),
    stdin: "ignore",
    stdout: "pipe",
    stderr: "ignore",
  });
  started.subprocesses.push(subprocess);
  started.scopes.add(launch.scope);
  const [child = 0, ...strays] = await linesUntilReady(subprocess);
  started.pids.push(child, ...strays);
  return { leader: subprocess.pid, child, strays };
}

function killQuietly(pid: number): void {
  // A program that wrote no pid wrote 0, and a signal to 0 or below reaches a whole group of this runner's.
  if (pid <= 1) {
    return;
  }
  try {
    process.kill(pid, "SIGKILL");
  } catch (error) {
    if (errorCodeOf(error) !== "ESRCH") {
      throw error;
    }
    // Gone already.
  }
}

/** Ends everything the world started: its programs, what they wrote, and whatever still carries one of its scopes. */
async function endAll(started: Started): Promise<void> {
  for (const scope of started.scopes) {
    const budget = { processes: SWEEP_PROCESSES };
    const left = sweep({ facts: hostFacts }, { id: scope, budget });
    if (left.kind === "known") {
      started.pids.push(...left.value);
    }
  }
  for (const pid of started.pids.splice(0)) {
    killQuietly(pid);
  }
  const subprocesses = started.subprocesses.splice(0);
  for (const subprocess of subprocesses) {
    subprocess.kill("SIGKILL");
  }
  await Promise.all(subprocesses.map((subprocess) => subprocess.exited));
}

/** Whether `pid` is gone, waiting a short while for it to be reaped. */
async function isGone(pid: number): Promise<boolean> {
  const deadline = performance.now() + GONE_WAIT_MS;
  while (hostFacts.fact(pid).kind !== "absent") {
    if (performance.now() > deadline) {
      return false;
    }
    await Bun.sleep(GONE_POLL_MS);
  }
  return true;
}

/** Facts whose list of the user's processes cannot be read, for the scan that cannot answer. */
function unlistable(facts: ProcessFacts): ProcessFacts {
  return {
    ...facts,
    ofUser: (): Read<readonly number[]> => ({ kind: "unreadable", reason: "the test refused" }),
  };
}

/** A world over session scopes of a root of its own. */
function sessionScopeWorld(): ScopeWorld {
  const run = crypto.randomUUID().slice(0, RUN_LENGTH);
  const root = `/tmp/seatd-session-world-${run}`;
  const started: Started = { subprocesses: [], pids: [], scopes: new Set() };
  const membership = createSessionMembership({ facts: hostFacts });
  return {
    scopes: sessionScopesOf(root),
    membership,
    otherRoot: sessionScopesOf(`/tmp/seatd-session-world-other-${run}`),
    unanswerable: sessionScopesOf(root, unlistable(hostFacts)),
    again: () => sessionScopesOf(root),
    limits: { memoryMax: MEMORY_CAP_BYTES, tasksMax: TASKS_CAP, stopTimeoutSeconds: STOP_TIMEOUT_SECONDS },
    underMebibytes: UNDER_MEBIBYTES,
    overMebibytes: OVER_MEBIBYTES,
    start: async (launch: ScopeLaunch, program: Program): Promise<StartedProgram> => {
      const begun = await startIn(started, { launch, argv: programArgv(program) });
      if (program.kind === "nests") {
        started.scopes.add(program.inner.scope);
        const until = performance.now() + ARRIVAL_MS;
        await arrival(membership, { id: program.inner.scope, pid: begun.child, until });
      }
      return begun;
    },
    isGone,
    isRunning: async (pid: number): Promise<boolean> => {
      await Bun.sleep(HOST_ACTS_MS);
      return hostFacts.fact(pid).kind === "known";
    },
    now: (): number => performance.now(),
    end: () => endAll(started),
  };
}

export type { Started };
export { endAll, hostFacts, pidsOver, programArgv, sessionScopesOf, sessionScopeWorld, startIn };
