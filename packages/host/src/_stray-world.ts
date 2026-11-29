import type { Stray } from "./containment-membership.contract.ts";

/*
 * What the containment suites' real worlds share to start a containment's program (.dev/plans/macos-support,
 * milestone 10): the stray program, the arguments each way of straying asks of it, and the read of what it wrote.
 * Nothing here holds a platform.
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

export { linesUntilReady, STRAY_ARGUMENTS, STRAY_PROGRAM, SYSTEM_SHELL_PROGRAM };
