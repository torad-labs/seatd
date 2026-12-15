import { type End, endEach, type Killer, own, ownChild, waitFor } from "./_acp-owned-processes.ts";
import type { JsonRecord } from "./acp.types.ts";
import { parseJsonRecordLine, recordField, stringField, wireObject } from "./acp-json.policy.ts";
import { createLaunchWitness, type LaunchWitness, recordedLaunchOf } from "./acp-launch-witness.adapter.ts";
import type { CommandStopResult, ConnectionLaunches } from "./acp-session-deps.types.ts";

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
  /** Started in the test runner's own process group, as a backend that makes no group for its command would. */
  readonly isUngrouped?: boolean | undefined;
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
      detached: how.isUngrouped !== true,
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
  call: {
    readonly callId: string;
    readonly command: string;
    readonly conversationId?: string;
    readonly isUngrouped?: boolean;
  },
): Promise<Launched> {
  const { witness } = scene;
  const command = await announcedCommand(
    witness,
    commandCall(call.callId, call.command, call.conversationId),
  );
  const child = scene.launch(command, { conversationId: call.conversationId, isUngrouped: call.isUngrouped });
  await recorded(witness, call.callId);
  return child;
}

/** Names with an identified shell, not merely an announcement. */
function launchesIn(witness: LaunchWitness, ...names: readonly string[]): readonly string[] {
  return names.filter((name) => recordedLaunchOf(witness.dir, name)?.identity.kind === "one").toSorted();
}

/**
 * Stops the launch `agy` announced under `name`, as a row bound to that launch does: by the launch's own token. A
 * name more than one launch claims binds to none, and is answered so.
 */
function stopNamed(launches: ConnectionLaunches, name: string): Promise<CommandStopResult> {
  const token = launches.launchTokenOf?.(name);
  if (token === "ambiguous") {
    return Promise.resolve({ outcome: "ambiguous" });
  }
  return launches.stopCommand({ taskId: name, token });
}

/** Watches the launch announced under `name` with no signal; nothing when the name binds to no one launch. */
function watchNamed(launches: ConnectionLaunches, name: string): Promise<boolean> | undefined {
  const token = launches.launchTokenOf?.(name);
  if (token === undefined || token === "ambiguous") {
    return undefined;
  }
  return launches.watchCommand?.({ taskId: name, token });
}

function isRunning(child: Launched): boolean {
  return child.exitCode === null && child.signalCode === null;
}

/**
 * Whether the process of this pid still runs, asked of the system and of nothing under test: a pid no process has, or
 * one whose process has exited and only waits to be reaped (state `Z`), does not. For a pid the test's own job named.
 */
function isProcessRunning(pid: number): boolean {
  const listed = Bun.spawnSync(["ps", "-o", "stat=", "-p", String(pid)], {
    stdout: "pipe",
    stderr: "ignore",
  });
  const state = listed.stdout.toString().trim();
  return state.length > 0 && !state.startsWith("Z");
}

/**
 * Registers the whole process group a detached launch leads to be ended while its shell still runs: the shell's
 * children are the test's own too, and ending the shell alone would leave them. Once the shell has been reaped its
 * number names the group no longer, and nothing is signalled: a job whose members outlive its shell ends them itself
 * (a file of the test's they run only as long as it exists).
 */
function ownGroup(host: Killer, child: Launched): End {
  return own(() => {
    if (!isRunning(child)) {
      return;
    }
    try {
      host.kill(-child.pid, "SIGKILL");
    } catch (error: unknown) {
      // No such group is a job that already ended whole.
      if (!(error instanceof Error && "code" in error && error.code === "ESRCH")) {
        throw error;
      }
    }
  });
}

/** What a launched job prints, read as it comes. */
interface Heard {
  /** Everything said so far, once that holds `wanted`. */
  until(wanted: string): Promise<string>;
  /** Everything said, once no process of the job holds its output open any more. */
  rest(): Promise<string>;
}

function heard(child: Launched): Heard {
  const reader = child.stdout.getReader();
  const decoder = new TextDecoder();
  let text = "";
  const hasMore = async (): Promise<boolean> => {
    const chunk = await reader.read();
    if (chunk.done) {
      return false;
    }
    text += decoder.decode(chunk.value, { stream: true });
    return true;
  };
  return {
    until: async (wanted: string): Promise<string> => {
      while (!text.includes(wanted)) {
        if (!(await hasMore())) {
          throw new Error(`the job ended before it said ${wanted}`);
        }
      }
      return text;
    },
    rest: async (): Promise<string> => {
      while (await hasMore()) {
        // Read to the end.
      }
      return text;
    },
  };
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

export type { Heard, Launched, Scene, SceneOptions };
export {
  announcedCommand,
  CONVERSATION,
  commandCall,
  heard,
  inScene,
  isProcessRunning,
  isRunning,
  launchCall,
  launchesIn,
  ownGroup,
  recorded,
  runHook,
  runHookOn,
  STEP,
  stopNamed,
  waitReady,
  watchNamed,
};
