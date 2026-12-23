/*
 * The test files `acp-scene-leftovers.integration.test.ts` runs a `bun test` over, as source text. Each starts a real
 * shell through the scene's own helpers (`inScene`, `scene.launch`), whose command leaves a loop that ignores TERM
 * running, and then fails on purpose or outlasts its timeout. None of them says how anything ends.
 *
 * The loop says its own pid once it runs. It runs while the harness's `keep` file exists and the harness's own runner
 * does (`kill -0`), so a scene that leaves it behind cannot leave it for good, whatever became of the harness; and once
 * the harness's `probe` file exists it writes its `answered` file each round, so that a loop still running is known by
 * its answer and not by waiting for it to end.
 *
 * A test's limit runs from its start, and Bun gives the test up, killing what it was running, only once the test hands
 * the thread back. So the scene holds the thread, from starting its shell until its loop has said its pid: however long
 * that takes, the loop runs before the test can be given up. No `spawnSync` is called meanwhile, as Bun kills one that
 * runs past the limit; the processes are read from the host (`hostProcesses`). A start that can no longer come, with
 * no process left that would make it, fails the scene at once, as does a process list that cannot be read.
 */

/** The scene's limit, which it outlasts on purpose. It is as short as can be, since nothing has to fit inside it. */
const GIVEN_UP_AFTER_MS = 1;

/**
 * What the scene started: a shell that waits for the job it left, one that ended and left it, one held unreaped by a
 * parent that never looks, or an agent behind a real connection (`_acp-owned-connection.ts`) that ignores its signal.
 */
type Shape = "waits" | "exited" | "unreaped" | "agent";
/** How the scene ends before it can end the job itself. */
type Ending = "fails" | "times out";

/** What the loop does each round until the harness's file is gone or its runner has: it answers the probe. */
function roundsOf(folder: string, runner: number): string {
  return `while [ -e ${folder}/keep ] && kill -0 ${runner} 2>/dev/null; do if [ -e ${folder}/probe ]; then : > ${folder}/answered; fi; sleep 0.05; done`;
}

function loopOf(folder: string, runner: number): string {
  const pid = `${folder}/pid`;
  // The subshell's own number, said by a child of it: `$BASHPID` is empty in the bash 3.2 macOS ships, `$$` is the parent's.
  return `(trap '' TERM; sh -c 'echo $PPID' > ${pid}.tmp; mv ${pid}.tmp ${pid}; ${roundsOf(folder, runner)})`;
}

/** The shell's command: it leaves the loop in its group, and waits for it, or ends and leaves it. */
function commandOf(shape: Shape, folder: string, runner: number): string {
  if (shape === "agent") {
    return `trap '' TERM; echo $$ > ${folder}/pid.tmp; mv ${folder}/pid.tmp ${folder}/pid; ${roundsOf(folder, runner)}`;
  }
  if (shape === "waits") {
    return `${loopOf(folder, runner)} & wait`;
  }
  return `${loopOf(folder, runner)} & exit 0`;
}

/** What starts the shell, the scene's own `bash` or a program that never reaps the shell it starts, and holds on. */
function launchOf(shape: Shape): string {
  if (shape === "agent") {
    return `
  openOwnedConnection(parseClaudeArgs([]), {
    bridge: parseAcpBridgeConfig(["--acp-bin=/bin/sh", "--acp-arg=-c", \`--acp-arg=\${COMMAND}\`]),
    cwd: "/tmp",
    env: { PATH: Bun.env.PATH ?? "/usr/bin:/bin" },
  });
  holdUntil(LOOP_SAID, hasRunningChild);`;
  }
  if (shape === "unreaped") {
    return `
  const child = scene.launch(COMMAND, { shell: SHELL });
  holdUntil(\`\${SHELL}.pid\`, () => hasRunningMember(child.pid));
  const shell = Number(readFileSync(\`\${SHELL}.pid\`, "utf8"));
  ownedStoppedGroup(shell);
  holdUntil(LOOP_SAID, () => hasRunningMember(shell));`;
  }
  return `
  const child = scene.launch(COMMAND);
  holdUntil(LOOP_SAID, () => hasRunningMember(child.pid));`;
}

/** What the scene does once the job runs: it fails, or it waits for ever and its test gives up. */
const ENDS: Readonly<Record<Ending, string>> = {
  fails: 'throw new Error("the scene fails on purpose");',
  "times out": "await new Promise(() => {});",
};

/** A test file whose one scene starts the job and then ends as `ending` says. */
function sceneThat(options: {
  readonly here: string;
  readonly folder: string;
  /** The harness's own process, whose end ends the loop. */
  readonly runner: number;
  readonly shape: Shape;
  readonly ending: Ending;
}): string {
  const { here, folder, runner, shape, ending } = options;
  let limit = "";
  if (ending === "times out") {
    limit = `, ${GIVEN_UP_AFTER_MS}`;
  }
  // Made before the test starts, and so outside its limit.
  let preparation = "";
  if (shape === "unreaped") {
    preparation = "const SHELL = await neverReapingShell();";
  }
  return `
import { afterAll, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import type { Read } from "@seatd/host/process-facts.port";
import { hostProcesses } from "${here}/../composition/platform.ts";
import { neverReapingShell, ownedStoppedGroup } from "${here}/_acp-earlier-arrival-scene.ts";
import { inScene } from "${here}/_acp-launch-witness-scene.ts";
import { openOwnedConnection } from "${here}/_acp-owned-connection.ts";
import { endOwned } from "${here}/_acp-owned-processes.ts";
import { parseClaudeArgs } from "${here}/acp-args.policy.ts";
import { parseAcpBridgeConfig } from "${here}/acp-bridge-config.policy.ts";

afterAll(endOwned);

const COMMAND = ${JSON.stringify(commandOf(shape, folder, runner))};
const LOOP_SAID = "${folder}/pid";
const HOLD_MS = 5;
${preparation}

/** Holds the thread until \`said\` is there, and fails once nothing runs that would write it. */
function holdUntil(said: string, isStillComing: () => boolean): void {
  for (;;) {
    const isComing = isStillComing();
    if (existsSync(said)) {
      return;
    }
    if (!isComing) {
      throw new Error(\`the scene could not start its loop: nothing runs that would write \${said}\`);
    }
    Bun.sleepSync(HOLD_MS);
  }
}

function runningIn(read: Read<readonly number[]>): readonly number[] {
  if (read.kind !== "known") {
    throw new Error(\`the scene could not read its processes: \${JSON.stringify(read)}\`);
  }
  return read.value;
}

/**
 * Whether the group has a running member. A listing is read one process after another: a leader that forks and ends
 * meanwhile leaves neither in it, so only a second listing, begun after, says the group has none.
 */
function hasRunningMember(group: number): boolean {
  if (runningIn(hostProcesses().inGroup(group)).length > 0) {
    return true;
  }
  return runningIn(hostProcesses().inGroup(group)).length > 0;
}

function hasRunningChild(): boolean {
  return runningIn(hostProcesses().children(process.pid)).some((pid) => hostProcesses().fact(pid).kind === "known");
}

test("the scene ${ending}", async () => {
  await inScene({ isScheduleDenied: false }, async (scene) => {${launchOf(shape)}
    ${ENDS[ending]}
  });
}${limit});
`;
}

export type { Ending, Shape };
export { sceneThat };
