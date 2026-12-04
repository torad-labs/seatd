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
const GATE_VARIABLE = "SEATD_TEST_GATE";
/** The programs a shim takes an announcement away with: `mv` now, and `rm` in the shims before it. */
const GATED_PROGRAMS: readonly string[] = ["mv", "rm"];

type Launched = Bun.Subprocess<"ignore", "pipe", "pipe">;

interface LaunchOptions {
  readonly conversationId?: string | undefined;
  /** A folder put on PATH right after the shims', whose programs the shim meets before the system's. */
  readonly pathFirst?: string | undefined;
  readonly env?: Readonly<Record<string, string>> | undefined;
}

/** One test's own witness and processes: integration tests run side by side (`bunfig.toml`). */
interface Scene {
  readonly witness: LaunchWitness;
  /** Starts `command` as `agy` does: `bash -c` found on PATH, leading its own group, in the conversation's name. */
  launch(command: string, options?: LaunchOptions): Launched;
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

/** What a group that holds nothing still running answers: none left, or (macOS) only ended ones not yet reaped. */
const ENDED_GROUP: ReadonlySet<string> = new Set(["ESRCH", "EPERM"]);

function endGroup(host: SceneHost, child: Launched): void {
  try {
    host.kill(-child.pid, "SIGKILL");
  } catch (error: unknown) {
    // A group that has already ended is what the test asked for.
    const code = errorCode(error);
    if (code === undefined || !ENDED_GROUP.has(code)) {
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
  const launch = (command: string, how: LaunchOptions = {}): Launched => {
    const path = [witness.binDir, how.pathFirst, Bun.env.PATH ?? ""].filter((part) => part !== undefined);
    const child = Bun.spawn(["bash", "-c", command], {
      env: {
        ...Bun.env,
        ...how.env,
        [PATH_VARIABLE]: path.join(":"),
        [CONVERSATION_VARIABLE]: how.conversationId ?? CONVERSATION,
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
  const child = scene.launch(call.command, { conversationId: call.conversationId });
  await recorded(witness, call.callId);
  return child;
}

/**
 * A pause for the first shim to take an announcement away: the programs it does that with, put on its PATH ahead of
 * the system's, run the real program, and the first of them to run then holds until the gate opens. It stops a shim
 * right after its first step, so a test can show what another shim does meanwhile.
 */
interface MoveGate {
  readonly launchOptions: LaunchOptions;
  /** Resolves once a shim is held. */
  held(): Promise<void>;
  open(): Promise<void>;
}

function gatedProgramOf(realProgram: string): string {
  const gate = `"$${GATE_VARIABLE}"`;
  return [
    "#!/bin/sh",
    `'${realProgram}' "$@"`,
    "s=$?",
    `if mkdir ${gate}/taken 2>/dev/null; then`,
    `  : > ${gate}/held`,
    `  while [ ! -e ${gate}/open ]; do sleep 0.01; done`,
    "fi",
    'exit "$s"',
    "",
  ].join("\n");
}

async function moveGateIn(witness: LaunchWitness): Promise<MoveGate> {
  const gate = `${witness.dir}/test-gate`;
  const programs: string[] = [];
  for (const program of GATED_PROGRAMS) {
    const realProgram = Bun.which(program);
    if (realProgram === null) {
      throw new Error(`no ${program} on PATH`);
    }
    programs.push(`${gate}/bin/${program}`);
    await Bun.write(`${gate}/bin/${program}`, gatedProgramOf(realProgram));
  }
  await Bun.$`chmod 700 ${programs}`;
  return {
    launchOptions: { pathFirst: `${gate}/bin`, env: { [GATE_VARIABLE]: gate } },
    held: async (): Promise<void> => {
      for (let attempt = 0; attempt < SETTLE_TRIES; attempt += 1) {
        if (await Bun.file(`${gate}/held`).exists()) {
          return;
        }
        await Bun.sleep(SETTLE_MS);
      }
      throw new Error("no shim reached the gate");
    },
    open: async (): Promise<void> => {
      await Bun.write(`${gate}/open`, "");
    },
  };
}

/** What hooks have announced and no shim has taken yet, by file. */
async function announcedIn(witness: LaunchWitness): Promise<readonly string[]> {
  return await Array.fromAsync(new Bun.Glob("*").scan(`${witness.dir}/calls`));
}

/** What a shim could not tell apart and put in doubt, by file, sorted. */
async function doubtedIn(witness: LaunchWitness): Promise<readonly string[]> {
  return (await Array.fromAsync(new Bun.Glob("*").scan(`${witness.dir}/doubt`))).toSorted();
}

/** Every name a launch was recorded under, sorted. */
async function launchesIn(witness: LaunchWitness): Promise<readonly string[]> {
  return (await Array.fromAsync(new Bun.Glob("*").scan(`${witness.dir}/launches`))).toSorted();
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
  announcedIn,
  CONVERSATION,
  commandCall,
  doubtedIn,
  inScene,
  isRunning,
  launchCall,
  launchesIn,
  moveGateIn,
  OTHER_CONVERSATION,
  recorded,
  runHook,
  runHookOn,
  STEP,
  waitReady,
};
