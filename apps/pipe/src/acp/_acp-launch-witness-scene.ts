import { isEndedState } from "@seatd/host/_own-group";
import { listenForHooks } from "../adapters/host-files/agy-hook-socket.adapter.ts";
import { endGroup, type Leader, startShell } from "./_acp-owned-groups.ts";
import { type End, endEach, type Killer, own, ownChild, waitFor } from "./_acp-owned-processes.ts";
import type { JsonRecord } from "./acp.types.ts";
import { generationOf } from "./acp-carried-records.policy.ts";
import { parseJsonRecordLine, recordField, stringField, wireObject } from "./acp-json.policy.ts";
import {
  type LaunchWitness,
  makeLaunchWitness,
  newWitnessName,
  recordedLaunchOf,
} from "./acp-launch-witness.adapter.ts";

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
/** A command that says each stop signal it is sent, and goes on. */
const COUNTING = "trap 'echo term' TERM; echo ready; while :; do sleep 0.05; done";

type Launched = Bun.Subprocess<"ignore", "pipe", "pipe">;

interface LaunchOptions {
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

/** A witness for one test, whose folder goes whole when it closes. */
function witnessOfItsOwn(options: SceneOptions): LaunchWitness {
  const epoch = crypto.randomUUID().replaceAll("-", "");
  const made = makeLaunchWitness(
    { root: "/tmp", name: newWitnessName() },
    { env: Bun.env, isScheduleDenied: options.isScheduleDenied, generation: generationOf(epoch, 1) },
  );
  if ("failure" in made) {
    throw new Error(`no launch witness could be made: ${made.failure}`);
  }
  return made.witness;
}

async function inScene(options: SceneOptions, body: (scene: Scene) => Promise<void>): Promise<void> {
  const witness = witnessOfItsOwn(options);
  // Ended last: the folder goes after every process the scene started.
  const ends: End[] = [own(() => witness.close())];
  const launch = (command: string, how: LaunchOptions = {}): Launched =>
    startShell(ends, [how.shell ?? "bash", "-c", command, ...(how.args ?? [])], {
      env: {
        ...Bun.env,
        [PATH_VARIABLE]: `${witness.binDir}:${Bun.env.PATH ?? ""}`,
        [CONVERSATION_VARIABLE]: CONVERSATION,
      },
      isUngrouped: how.isUngrouped,
    });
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
async function answerOfHook(witness: LaunchWitness, input: string): Promise<JsonRecord> {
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

/** The hook's answer on a witness no connection listens on: a session that answers every call `reply` stands in. */
async function runHookOn(
  witness: LaunchWitness,
  input: string,
  reply: JsonRecord = { decision: "allow" },
): Promise<JsonRecord> {
  const session = listenForHooks(witness.dir, (hook) => hook.answer(reply));
  try {
    return await answerOfHook(witness, input);
  } finally {
    session.close();
  }
}

function runHook(witness: LaunchWitness, call: JsonRecord): Promise<JsonRecord> {
  return runHookOn(witness, JSON.stringify(call));
}

function commandCall(callId: string, command: string, conversationId = CONVERSATION): JsonRecord {
  return {
    hookEventName: "PreToolUse",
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
function boundCommandOf(reply: JsonRecord): string {
  const command = stringField(recordField(reply, "overwrite"), "CommandLine");
  if (reply.decision !== "allow" || command === undefined) {
    throw new Error(`the hook did not return a bound command: ${JSON.stringify(reply)}`);
  }
  return command;
}

async function announcedCommand(witness: LaunchWitness, call: JsonRecord): Promise<string> {
  return boundCommandOf(await runHook(witness, call));
}

/** The same, asked of the session whose connection listens on the witness. */
async function commandAllowedBySession(witness: LaunchWitness, call: JsonRecord): Promise<string> {
  return boundCommandOf(await answerOfHook(witness, JSON.stringify(call)));
}

/** One call as `agy` makes it: the hook first, then the launch, which the shim records. */
async function launchCall(
  scene: Scene,
  call: {
    readonly callId: string;
    readonly command: string;
    readonly isUngrouped?: boolean;
  },
): Promise<Launched> {
  const { witness } = scene;
  const command = await announcedCommand(witness, commandCall(call.callId, call.command));
  const child = scene.launch(command, { isUngrouped: call.isUngrouped });
  await recorded(witness, call.callId);
  return child;
}

/** One call as `agy` makes it, once its job has said it is under way. */
async function serving(scene: Scene, callId: string, command: string): Promise<Launched> {
  const child = await launchCall(scene, { callId, command });
  await heard(child).until("ready");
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
 * one whose process has ended (`isEndedState`), does not. For a pid the test's own job named.
 */
function isProcessRunning(pid: number): boolean {
  const listed = Bun.spawnSync(["ps", "-o", "stat=", "-p", String(pid)], {
    stdout: "pipe",
    stderr: "ignore",
  });
  const state = listed.stdout.toString().trim();
  return state.length > 0 && !isEndedState(state);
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

/** What a launched job prints, read as it comes. */
interface Heard {
  /** Everything said so far, once that holds `wanted` (a text, or a reading of everything said so far that is true). */
  until(wanted: string | ((said: string) => boolean)): Promise<string>;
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
    until: async (wanted: string | ((said: string) => boolean)): Promise<string> => {
      const holds = (said: string): boolean => {
        if (typeof wanted === "string") {
          return said.includes(wanted);
        }
        return wanted(said);
      };
      while (!holds(text)) {
        if (!(await hasMore())) {
          throw new Error(`the job ended before it said ${String(wanted)}`);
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
  COUNTING,
  commandAllowedBySession,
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
  serving,
  waitReady,
  witnessOfItsOwn,
};
