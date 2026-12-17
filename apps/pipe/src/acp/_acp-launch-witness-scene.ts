import { endGroup, endLeftGroup, type Leader } from "./_acp-owned-groups.ts";
import { type End, endEach, type Killer, own, ownChild, waitFor } from "./_acp-owned-processes.ts";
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
    ends.push(ownLaunched(child, how.isUngrouped !== true));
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

function isRunning(child: Pick<Leader, "exitCode" | "signalCode">): boolean {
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
 * Registers the whole process group a leader leads to be ended by KILL (`_acp-owned-groups.ts`): the shell's children
 * are the test's own too, and ending the shell alone would leave them, as would a job its shell left behind when it
 * ended. A group whose leader has ended is reached through a member that still runs, never by its number alone, so a
 * number given to a stranger since is never signalled.
 */
function ownGroup(host: Killer, leader: Leader): End {
  return own(() => endGroup(host, leader));
}

/**
 * Registers a shell started detached, which leads a group of its own: its end ends the group and then the shell, so
 * whatever the command left in the background goes with the scene. A shell started in the runner's own group leads
 * none, and only the shell is ended.
 */
function ownLaunched(child: Launched, isLeader: boolean): End {
  const endChild = ownChild(child);
  if (!isLeader) {
    return endChild;
  }
  const endLed = own(() => endLeftGroup(child));
  return (): void => endEach([endChild, endLed]);
}

/** What a launched job prints, read as it comes. */
interface Heard {
  /** Everything said so far, once that holds `wanted`. */
  until(wanted: string): Promise<string>;
  /**
   * Once the job has gone round its loop twice more, saying `tick` each time: a signal sent to it before is then taken
   * and said, whatever the machine's speed, and none is waited for by the clock.
   */
  settled(): Promise<void>;
  /** Everything said, once no process of the job holds its output open any more. */
  rest(): Promise<string>;
}

/** Two rounds after a signal was sent: a trap runs when the command it found running ends, before the next round. */
const TICKS_TO_SETTLE = 2;
const TICK = "tick";

function ticksIn(text: string): number {
  return text.split("\n").filter((line) => line === TICK).length;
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
    settled: async (): Promise<void> => {
      const wanted = ticksIn(text) + TICKS_TO_SETTLE;
      while (ticksIn(text) < wanted) {
        if (!(await hasMore())) {
          throw new Error("the job ended before it settled");
        }
      }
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
  ownLaunched,
  recorded,
  runHook,
  runHookOn,
  STEP,
  waitReady,
};
