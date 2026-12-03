import type { JsonRecord } from "./acp.types.ts";
import { errorCode } from "./acp-error.policy.ts";
import { parseJsonRecordLine, wireObject } from "./acp-json.policy.ts";
import { createLaunchWitness, type LaunchWitness } from "./acp-launch-witness.adapter.ts";

/*
 * One launch-witness test's world (`acp-launch-witness.adapter.integration.test.ts`): a witness of its own, the hook
 * run as `agy` runs it, and commands launched as `agy` launches them, each ended when the scene closes.
 */

const CONVERSATION = "conv-1";
const OTHER_CONVERSATION = "conv-2";
const CONVERSATION_VARIABLE = "ANTIGRAVITY_CONVERSATION_ID";
const PATH_VARIABLE = "PATH";
const HOOK_COMMAND = /"command":"(?<command>(?:[^"\\]|\\.)*)"/u;
const STEP = 7;
const SETTLE_MS = 20;
const SETTLE_TRIES = 250;

type Launched = Bun.Subprocess<"ignore", "pipe", "pipe">;

/** One test's own witness and processes: integration tests run side by side (`bunfig.toml`). */
interface Scene {
  readonly witness: LaunchWitness;
  /** Starts `command` as `agy` does: `bash -c` found on PATH, leading its own group, in the conversation's name. */
  launch(command: string, conversationId?: string): Launched;
}

/** The test's own process: the one a stop looks under, and the one that ends what a scene started. */
interface SceneHost {
  readonly pid: number;
  kill(pid: number, signal: string): void;
}

interface SceneOptions {
  readonly isScheduleDenied: boolean;
  readonly host: SceneHost;
}

function endGroup(host: SceneHost, child: Launched): void {
  try {
    host.kill(-child.pid, "SIGKILL");
  } catch (error: unknown) {
    // A group that is already gone is what the test asked for.
    if (errorCode(error) !== "ESRCH") {
      throw error;
    }
  }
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
  const started: Launched[] = [];
  const launch = (command: string, conversationId = CONVERSATION): Launched => {
    const child = Bun.spawn(["bash", "-c", command], {
      env: {
        ...Bun.env,
        [PATH_VARIABLE]: `${witness.binDir}:${Bun.env.PATH ?? ""}`,
        [CONVERSATION_VARIABLE]: conversationId,
      },
      detached: true,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    started.push(child);
    return child;
  };
  try {
    await body({ witness, launch });
  } finally {
    for (const child of started) {
      endGroup(options.host, child);
    }
    witness.close();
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
  const answer = parseJsonRecordLine(await new Response(hook.stdout).text());
  if ((await hook.exited) !== 0 || answer === undefined) {
    throw new Error("the hook failed, which fails the call agy asked about");
  }
  return answer;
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

async function recorded(witness: LaunchWitness, callId: string): Promise<void> {
  for (let attempt = 0; attempt < SETTLE_TRIES; attempt += 1) {
    if (await Bun.file(`${witness.dir}/launches/${callId}`).exists()) {
      return;
    }
    await Bun.sleep(SETTLE_MS);
  }
  throw new Error(`no launch was recorded for ${callId}`);
}

/** One call as `agy` makes it: the hook first, then the launch, which the shim records. */
async function launchCall(
  scene: Scene,
  call: { readonly callId: string; readonly command: string; readonly conversationId?: string },
): Promise<Launched> {
  const { witness } = scene;
  const answer = await runHook(witness, commandCall(call.callId, call.command, call.conversationId));
  if (answer.decision !== "allow") {
    throw new Error("the hook did not allow the command");
  }
  const child = scene.launch(call.command, call.conversationId);
  await recorded(witness, call.callId);
  return child;
}

/** What hooks have announced and no shim has taken yet, by file. */
async function announcedIn(witness: LaunchWitness): Promise<readonly string[]> {
  return await Array.fromAsync(new Bun.Glob("*").scan(`${witness.dir}/calls`));
}

function isRunning(child: Launched): boolean {
  return child.exitCode === null && child.signalCode === null;
}

export type { Launched, Scene, SceneOptions };
export {
  announcedIn,
  CONVERSATION,
  commandCall,
  inScene,
  isRunning,
  launchCall,
  OTHER_CONVERSATION,
  recorded,
  runHook,
  runHookOn,
  STEP,
};
