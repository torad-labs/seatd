import { linesUntilReady, STRAY_ARGUMENTS, STRAY_PROGRAM } from "./_stray-world.ts";
import type {
  ContainmentWorld,
  NestedContainments,
  Stray,
  StrayContainment,
  WorldContainment,
  WorldLaunch,
} from "./containment-membership.contract.ts";
import type { ProcessFacts } from "./process-facts.port.ts";
import { launchVariablesOf, SCOPE_VARIABLES } from "./scope-variables.ts";
import { createSessionMembership } from "./session-membership.ts";

/*
 * The real world session containment's membership passes its suite in (.dev/plans/macos-support, milestone 10): Bun
 * processes started with a launch's variables, read through the platform's ProcessFacts, with or without a terminal
 * of their own. It holds nothing platform-bound, so it runs on Linux and on a Mac alike.
 */

/** Above Linux's largest pid (2^22) and macOS's (99,999), so no process has it. */
const NO_SUCH_PID = 4_206_649;
const COLUMNS = 80;
const ROWS = 24;
const ID_LENGTH = 8;
const LINE_BREAK = /\r?\n/u;

/** The world's environment for a process: the runner's, less any placement it carries, with `variables` laid over. */
function environmentWith(variables: Readonly<Record<string, string>>): Record<string, string | undefined> {
  const base: Record<string, string | undefined> = { ...Bun.env };
  for (const name of SCOPE_VARIABLES) {
    delete base[name];
  }
  return { ...base, ...variables };
}

/** A fresh scope id for one of this world's containments. */
function scopeNamed(role: string): string {
  return `seatd-spawn-session-${role}-${crypto.randomUUID().slice(0, ID_LENGTH)}.scope`;
}

/** The processes a world started, and the pids its programs wrote, all ended at the world's end. */
interface Started {
  readonly subprocesses: Bun.Subprocess[];
  readonly pids: number[];
}

/** How the world starts the stray program in a containment: on a pipe, or on a terminal of its own. */
interface ProgramStart {
  readonly id: string;
  readonly arguments: readonly string[];
  readonly hasTerminal?: boolean;
}

/** The stray program started in scope `id` on a terminal of its own, with the pids it wrote. */
async function startOnTerminal(
  start: ProgramStart,
): Promise<{ readonly subprocess: Bun.Subprocess; readonly pids: number[] }> {
  let written = "";
  const { promise, resolve } = Promise.withResolvers<number[]>();
  const subprocess = Bun.spawn([...STRAY_PROGRAM, ...start.arguments], {
    env: environmentWith(launchVariablesOf(start.id)),
    terminal: {
      cols: COLUMNS,
      rows: ROWS,
      data: (_terminal: unknown, chunk: Uint8Array): void => {
        written += new TextDecoder().decode(chunk);
        const lines = written.split(LINE_BREAK).map((line) => line.trim());
        if (lines.includes("ready")) {
          resolve(lines.filter((line) => line !== "" && line !== "ready").map(Number));
        }
      },
    },
  });
  return { subprocess, pids: await promise };
}

/** A stray program the world started: its leader, the pids it wrote, and its exit. */
interface Program {
  readonly leader: number;
  readonly pids: readonly number[];
  readonly exited: Promise<unknown>;
}

/** Starts the stray program in scope `id`, keeping what it started for the world's end. */
async function startProgram(started: Started, start: ProgramStart): Promise<Program> {
  if (start.hasTerminal === true) {
    const program = await startOnTerminal(start);
    started.subprocesses.push(program.subprocess);
    started.pids.push(...program.pids);
    return { leader: program.subprocess.pid, pids: program.pids, exited: program.subprocess.exited };
  }
  const subprocess = Bun.spawn([...STRAY_PROGRAM, ...start.arguments], {
    env: environmentWith(launchVariablesOf(start.id)),
    stdin: "ignore",
    stdout: "pipe",
    stderr: "ignore",
  });
  started.subprocesses.push(subprocess);
  const pids = await linesUntilReady(subprocess);
  started.pids.push(...pids);
  return { leader: subprocess.pid, pids, exited: subprocess.exited };
}

function errorCodeOf(error: unknown): string | undefined {
  if (typeof error === "object" && error !== null && "code" in error && typeof error.code === "string") {
    return error.code;
  }
  return undefined;
}

/** Kills `pid`, which may be gone already. */
function killQuietly(pid: number): void {
  // A program that wrote no pid wrote 0, and a signal to 0 or below reaches a whole group of this runner's.
  if (pid <= 1) {
    return;
  }
  try {
    process.kill(pid, "SIGKILL");
  } catch (error) {
    if (errorCodeOf(error) === "ESRCH") {
      return;
    }
    throw error;
  }
}

/** Ends every process the world started, its programs' own included, and waits for the ones it can. */
async function endAll(started: Started): Promise<void> {
  for (const pid of started.pids.splice(0)) {
    killQuietly(pid);
  }
  const subprocesses = started.subprocesses.splice(0);
  for (const subprocess of subprocesses) {
    subprocess.kill("SIGKILL");
  }
  await Promise.all(subprocesses.map((subprocess) => subprocess.exited));
}

/** Starts the stray program in a containment, the way the world was asked to start every leader. */
type Start = (begin: ProgramStart) => Promise<Program>;

/** A containment whose leader started one idle child. */
async function contained(start: Start, id: string): Promise<WorldContainment> {
  const program = await start({ id, arguments: ["idle"] });
  return {
    id,
    leader: program.leader,
    child: program.pids[0] ?? 0,
    end: async (): Promise<void> => {
      for (const pid of [...program.pids, program.leader]) {
        killQuietly(pid);
      }
      await program.exited;
    },
  };
}

/** A containment whose leader started a process through a second containment's launch, which sets its variables. */
async function nested(start: Start): Promise<NestedContainments> {
  const [outer, inner] = [scopeNamed("outer"), scopeNamed("inner")];
  const placed = Object.entries(launchVariablesOf(inner)).map(([name, value]) => `${name}=${value}`);
  const program = await start({ id: outer, arguments: ["nested", "/usr/bin/env", ...placed] });
  return {
    outer: { id: outer, leader: program.leader },
    inner: { id: inner, pid: program.pids[0] ?? 0 },
  };
}

/** A process in no containment: Bun waiting, with the runner's environment less any placement. */
async function outsiderOf(started: Started): Promise<number> {
  const outsider = Bun.spawn([...STRAY_PROGRAM], {
    env: environmentWith({}),
    stdin: "ignore",
    stdout: "pipe",
    stderr: "ignore",
  });
  started.subprocesses.push(outsider);
  await linesUntilReady(outsider);
  return outsider.pid;
}

/** The world over these facts; `hasTerminal` starts each containment's leader on a terminal of its own. */
function createSessionWorld(
  facts: ProcessFacts,
  options: { readonly hasTerminal?: boolean } = {},
): ContainmentWorld {
  const started: Started = { subprocesses: [], pids: [] };
  const start: Start = (begin: ProgramStart) =>
    startProgram(started, { ...begin, hasTerminal: options.hasTerminal === true });
  return {
    membership: createSessionMembership({ facts }),
    contain: (id?: string): Promise<WorldContainment> => contained(start, id ?? scopeNamed("contract")),
    launch: async (): Promise<WorldLaunch> => {
      const id = scopeNamed("launch");
      const program = await start({ id, arguments: [] });
      return {
        id,
        pid: program.leader,
        hasWrapper: false,
        end: async (): Promise<void> => {
          killQuietly(program.leader);
          await program.exited;
        },
      };
    },
    stray: async (how: Stray): Promise<StrayContainment> => {
      const id = scopeNamed("stray");
      const program = await start({ id, arguments: [STRAY_ARGUMENTS[how]] });
      return { id, leader: program.leader, stray: program.pids[0] ?? 0 };
    },
    nest: (): Promise<NestedContainments> => nested(start),
    outsider: (): Promise<number> => outsiderOf(started),
    absentPid: (): number => NO_SUCH_PID,
    end: () => endAll(started),
  };
}

export type { Started };
export { createSessionWorld, endAll, startProgram };
