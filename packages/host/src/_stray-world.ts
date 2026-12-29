import type { Stray } from "./containment-membership.contract.ts";
import type { ContainmentMembership } from "./containment-membership.port.ts";
import { SCOPE_VARIABLES } from "./scope-variables.ts";
import { codeOf } from "./thrown-error.ts";

/*
 * What the containment suites' real worlds share to start a containment's program: the stray program, the arguments
 * each way of straying asks of it, the environment it starts in, and how it is waited for and ended. Nothing here
 * holds a platform.
 */

/** The program a real world's containment runs (_stray-program.ts), run by this Bun. */
const STRAY_PROGRAM: readonly string[] = [
  process.execPath,
  Bun.fileURLToPath(new URL("./_stray-program.ts", import.meta.url)),
];
/** What the stray program is asked to start for each way a process strays. */
const STRAY_ARGUMENTS: Readonly<Record<Stray, string>> = {
  ownSession: "own-session",
  orphaned: "orphaned",
  cleared: "cleared",
};

/** How long a process started through a second scope's launch may take to arrive in it, and how often it is looked for. */
const ARRIVAL_MS = 20_000;
const ARRIVAL_LOOK_MS = 25;

/** The runner's environment less any placement it carries, with a launch's variables laid over. */
function environmentWith(variables: Readonly<Record<string, string>>): Record<string, string | undefined> {
  const base: Record<string, string | undefined> = { ...Bun.env };
  for (const name of SCOPE_VARIABLES) {
    delete base[name];
  }
  return { ...base, ...variables };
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
    if (codeOf(error) === "ESRCH") {
      return;
    }
    throw error;
  }
}

/** Waits until `pid` is inside scope `id`, as a launch with a wrapper places it a moment after it starts. */
async function arrival(
  membership: ContainmentMembership,
  placed: { readonly id: string; readonly pid: number },
): Promise<void> {
  const { id, pid } = placed;
  const deadline = performance.now() + ARRIVAL_MS;
  while (membership.membership({ id, leader: pid }, pid) !== "inside") {
    if (performance.now() > deadline) {
      throw new Error(`process ${pid} never arrived in ${id}`);
    }
    await Bun.sleep(ARRIVAL_LOOK_MS);
  }
}

/** The pids a program wrote, one a line, up to its `ready`. */
async function linesUntilReady(subprocess: Bun.Subprocess<"ignore", "pipe", "ignore">): Promise<number[]> {
  const reader = subprocess.stdout.getReader();
  let said = "";
  while (!said.split("\n").includes("ready")) {
    const chunk = await reader.read();
    if (chunk.done) {
      throw new Error(`the program ended before it was ready, having written '${said}'`);
    }
    said += new TextDecoder().decode(chunk.value);
  }
  reader.releaseLock();
  return said
    .split("\n")
    .filter((line) => line !== "" && line !== "ready")
    .map(Number);
}

/**
 * The host's own shell and sleep, as a plain shell seat runs them: a sleep it waits for, and a second under `nohup`,
 * disowned. On macOS every one of them is a platform binary whose environment no other process may read.
 */
const SYSTEM_SHELL_PROGRAM: readonly string[] = [
  "/bin/bash",
  "-c",
  "sleep 600 & echo $!; nohup sleep 600 >/dev/null 2>&1 & echo $!; disown; echo ready; wait",
];

export {
  arrival,
  environmentWith,
  killQuietly,
  linesUntilReady,
  STRAY_ARGUMENTS,
  STRAY_PROGRAM,
  SYSTEM_SHELL_PROGRAM,
};
