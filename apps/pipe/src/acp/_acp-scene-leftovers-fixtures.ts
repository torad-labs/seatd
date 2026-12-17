/*
 * The test files `acp-scene-leftovers.integration.test.ts` runs a `bun test` over, as source text. Each starts a real
 * shell through the scene's own helpers (`inScene`, `scene.launch`), whose command leaves a loop that ignores TERM
 * running, and then fails on purpose or outlasts its timeout. None of them says how anything ends.
 *
 * The loop says its own pid once it runs. It runs while the harness's `keep` file exists and the harness's own runner
 * does (`kill -0`), so a scene that leaves it behind cannot leave it for good, whatever became of the harness; and once
 * the harness's `probe` file exists it writes its `answered` file each round, so that a loop still running is known by
 * its answer and not by waiting for it to end.
 */

/** The first test's limit, which it outlasts on purpose. */
const GIVEN_UP_AFTER_MS = 200;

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

/** What starts the shell: the scene's own `bash`, or a program that never reaps the shell it starts. */
function launchOf(shape: Shape): string {
  if (shape === "agent") {
    return `
  openOwnedConnection(parseClaudeArgs([]), {
    bridge: parseAcpBridgeConfig(["--acp-bin=/bin/sh", "--acp-arg=-c", \`--acp-arg=\${COMMAND}\`]),
    cwd: "/tmp",
    env: { PATH: Bun.env.PATH ?? "/usr/bin:/bin" },
  });`;
  }
  if (shape === "unreaped") {
    return `
  const shell = await neverReapingShell();
  const child = scene.launch(COMMAND, { shell });
  await ownedShellGroup(heard(child));`;
  }
  return `
  scene.launch(COMMAND);`;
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
  return `
import { afterAll, test } from "bun:test";
import { neverReapingShell, ownedShellGroup } from "${here}/_acp-earlier-arrival-scene.ts";
import { heard, inScene } from "${here}/_acp-launch-witness-scene.ts";
import { openOwnedConnection } from "${here}/_acp-owned-connection.ts";
import { endOwned, waitFor } from "${here}/_acp-owned-processes.ts";
import { parseClaudeArgs } from "${here}/acp-args.policy.ts";
import { parseAcpBridgeConfig } from "${here}/acp-bridge-config.policy.ts";

afterAll(endOwned);

const COMMAND = ${JSON.stringify(commandOf(shape, folder, runner))};
const LOOP_SAID = "${folder}/pid";

/** The loop runs: it has said its pid. */
async function loopRuns(): Promise<void> {
  await waitFor(() => Bun.file(LOOP_SAID).exists(), "the loop's pid", () => false);
}

test("the scene ${ending}", async () => {
  await inScene({ isScheduleDenied: false }, async (scene) => {${launchOf(shape)}
    await loopRuns();
    ${ENDS[ending]}
  });
}${limit});

// Another test of the file runs beside it, and ends once the loop runs: the runner's scope for the file (\`afterAll\`)
// comes after the first test gave up, and not before the loop was there to be ended.
test("a test beside it", async () => {
  await loopRuns();
});
`;
}

export type { Ending, Shape };
export { sceneThat };
