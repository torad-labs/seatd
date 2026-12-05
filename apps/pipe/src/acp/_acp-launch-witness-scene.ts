import { type End, endEach, own, ownChild, waitFor } from "./_acp-owned-processes.ts";
import type { JsonRecord } from "./acp.types.ts";
import { parseJsonRecordLine, recordField, stringField, wireObject } from "./acp-json.policy.ts";
import { createLaunchWitness, type LaunchWitness, recordedLaunchOf } from "./acp-launch-witness.adapter.ts";

/*
 * One launch-witness test's world (`acp-launch-witness.adapter.integration.test.ts`): a witness of its own, the hook
 * run as `agy` runs it, and commands launched as `agy` launches them, each ended when the scene closes, or by the
 * test file's `afterAll` (`endOwned`) when a timed-out body never reached its `finally` (`_acp-owned-processes.ts`).
 */

const CONVERSATION = "conv-1";
const CONVERSATION_VARIABLE = "ANTIGRAVITY_CONVERSATION_ID";
const PATH_VARIABLE = "PATH";
const HOOK_COMMAND = /"command":"(?<command>(?:[^"\\]|\\.)*)"/u;
const STEP = 7;

type Launched = Bun.Subprocess<"ignore", "pipe", "pipe">;

interface LaunchOptions {
  readonly conversationId?: string | undefined;
  readonly shell?: string | undefined;
  readonly args?: readonly string[] | undefined;
}

/** One test's own witness and processes: integration tests run side by side (`bunfig.toml`). */
interface Scene {
  readonly witness: LaunchWitness;
  /** Starts `command` as `agy` does: `bash -c` found on PATH, leading its own group, in the conversation's name. */
  launch(command: string, options?: LaunchOptions): Launched;
}

interface SceneOptions {
  readonly isScheduleDenied: boolean;
}

async function inScene(options: SceneOptions, body: (scene: Scene) => Promise<void>): Promise<void> {
  const witness = createLaunchWitness({
    env: Bun.env,
    isScheduleDenied: options.isScheduleDenied,
    log: (): void => undefined,
  });
  if (witness === undefined) {
    throw new Error("no launch witness could be made");
  }
  // Ended last: the folder goes after every process the scene started.
  const ends: End[] = [own(() => witness.close())];
  const launch = (command: string, how: LaunchOptions = {}): Launched => {
    const child = Bun.spawn([how.shell ?? "bash", "-c", command, ...(how.args ?? [])], {
      env: {
        ...Bun.env,
        [PATH_VARIABLE]: `${witness.binDir}:${Bun.env.PATH ?? ""}`,
        [CONVERSATION_VARIABLE]: how.conversationId ?? CONVERSATION,
      },
      detached: true,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    ends.push(ownChild(child));
    return child;
  };
  try {
    await body({ witness, launch });
  } finally {
    endEach(ends);
  }
}

/** The command line the hook file tells `agy` to run. */
async function hookCommandOf(witness: LaunchWitness): Promise<string> {
  const text = await Bun.file(`${witness.dir}/.agents/hooks.json`).text();
  const command: unknown = JSON.parse(`"${HOOK_COMMAND.exec(text)?.groups?.command ?? ""}"`);
  if (typeof command !== "string" || command.length === 0) {
    throw new Error("the hook file names no command");
  }
  return command;
}

/** Runs the hook as `agy` does, through a shell, with `input` on stdin; what it answered. */
async function runHookOn(witness: LaunchWitness, input: string): Promise<JsonRecord> {
  const hook = Bun.spawn(["sh", "-c", await hookCommandOf(witness)], {
    stdin: new Blob([input]),
    stdout: "pipe",
    stderr: "inherit",
  });
  const endHook = ownChild(hook);
  try {
    const answer = parseJsonRecordLine(await new Response(hook.stdout).text());
    if ((await hook.exited) !== 0 || answer === undefined) {
      throw new Error("the hook failed, which fails the call agy asked about");
    }
    return answer;
  } finally {
    endHook();
  }
}

function runHook(witness: LaunchWitness, call: JsonRecord): Promise<JsonRecord> {
  return runHookOn(witness, JSON.stringify(call));
}

function commandCall(callId: string, command: string, conversationId = CONVERSATION): JsonRecord {
  return {
    conversationId,
    stepIdx: STEP,
    toolCall: { id: callId, name: "run_command", args: wireObject([["CommandLine", command]]) },
  };
}

/** Whether the witness's folder has gone, so nothing it waits for will ever come (its scene or connection closed). */
async function isClosed(witness: LaunchWitness): Promise<boolean> {
  return !(await Bun.file(`${witness.dir}/.agents/hooks.json`).exists());
}

async function recorded(witness: LaunchWitness, callId: string): Promise<void> {
  await waitFor(
    () => recordedLaunchOf(witness.dir, callId)?.identity.kind === "one",
    `a launch recorded for ${callId}`,
    () => isClosed(witness),
  );
}

/** The arguments a backend honoring PreToolUse.overwrite actually executes. */
async function announcedCommand(witness: LaunchWitness, call: JsonRecord): Promise<string> {
  const reply = await runHook(witness, call);
  const command = stringField(recordField(reply, "overwrite"), "CommandLine");
  if (reply.decision !== "allow" || command === undefined) {
    throw new Error("the hook did not return a bound command");
  }
  return command;
}

/** One call as `agy` makes it: the hook first, then the launch, which the shim records. */
async function launchCall(
  scene: Scene,
  call: { readonly callId: string; readonly command: string; readonly conversationId?: string },
): Promise<Launched> {
  const { witness } = scene;
  const command = await announcedCommand(
    witness,
    commandCall(call.callId, call.command, call.conversationId),
  );
  const child = scene.launch(command, { conversationId: call.conversationId });
  await recorded(witness, call.callId);
  return child;
}

/** Names with an identified shell, not merely an announcement. */
function launchesIn(witness: LaunchWitness, ...names: readonly string[]): readonly string[] {
  return names.filter((name) => recordedLaunchOf(witness.dir, name)?.identity.kind === "one").toSorted();
}

function isRunning(child: Launched): boolean {
  return child.exitCode === null && child.signalCode === null;
}

/** Resolves once a launched command has printed something, so its shim has done its work and become the shell. */
async function waitReady(child: Launched): Promise<void> {
  const reader = child.stdout.getReader();
  try {
    const chunk = await reader.read();
    if (chunk.done) {
      throw new Error("launched command ended before signalling ready");
    }
  } finally {
    reader.releaseLock();
  }
}

export type { Launched, Scene, SceneOptions };
export {
  announcedCommand,
  CONVERSATION,
  commandCall,
  inScene,
  isRunning,
  launchCall,
  launchesIn,
  recorded,
  runHook,
  runHookOn,
  STEP,
  waitReady,
};
