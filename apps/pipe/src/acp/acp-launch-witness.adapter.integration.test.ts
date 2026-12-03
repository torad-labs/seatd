import { expect, test } from "bun:test";
import type { JsonRecord } from "./acp.types.ts";
import { stopCommandUnder } from "./acp-command-stop.adapter.ts";
import { errorCode } from "./acp-error.policy.ts";
import { parseJsonRecordLine, wireObject } from "./acp-json.policy.ts";
import { createLaunchWitness, type LaunchWitness } from "./acp-launch-witness.adapter.ts";

/*
 * The launch witness with its real parts: the hook this program runs as, the shell shim on PATH and real processes.
 * A stop of one `run_command` call signals the process that call launched, and never a neighbour running the very
 * same command, a shell that replaced itself with `exec`, or anything else.
 */

const CONVERSATION = "conv-1";
const OTHER_CONVERSATION = "conv-2";
const CONVERSATION_VARIABLE = "ANTIGRAVITY_CONVERSATION_ID";
const PATH_VARIABLE = "PATH";
const HOOK_COMMAND = /"command":"(?<command>(?:[^"\\]|\\.)*)"/u;
const STEP = 7;
const SETTLE_MS = 20;
const SETTLE_TRIES = 250;

type Launched = Bun.Subprocess<"ignore", "pipe", "inherit">;

/** One test's own witness and processes: integration tests run side by side (`bunfig.toml`). */
interface Scene {
  readonly witness: LaunchWitness;
  /** Starts `command` as `agy` does: `bash -c` found on PATH, leading its own group, in the conversation's name. */
  launch(command: string, conversationId?: string): Launched;
}

function endGroup(child: Launched): void {
  try {
    process.kill(-child.pid, "SIGKILL");
  } catch (error: unknown) {
    // A group that is already gone is what the test asked for.
    if (errorCode(error) !== "ESRCH") {
      throw error;
    }
  }
}

async function inScene(
  options: { readonly isScheduleDenied: boolean },
  body: (scene: Scene) => Promise<void>,
): Promise<void> {
  const witness = createLaunchWitness({ env: Bun.env, ...options, log: (): void => undefined });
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
      stderr: "inherit",
    });
    started.push(child);
    return child;
  };
  try {
    await body({ witness, launch });
  } finally {
    for (const child of started) {
      endGroup(child);
    }
    witness.close();
  }
}

const PLAIN = { isScheduleDenied: false };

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

function isRunning(child: Launched): boolean {
  return child.exitCode === null && child.signalCode === null;
}

function stop(witness: LaunchWitness, taskId: string, command: string | undefined): Promise<string> {
  return stopCommandUnder({ rootPid: process.pid, witnessDir: witness.dir }, { taskId, command });
}

test("of two calls running the very same command, a stop ends the one it names and leaves the other", async () => {
  await inScene(PLAIN, async (scene) => {
    const first = await launchCall(scene, { callId: "call_1", command: "sleep 600" });
    const second = await launchCall(scene, { callId: "call_2", command: "sleep 600" });

    expect(await stop(scene.witness, "call_2", "sleep 600")).toBe("stopped");
    await second.exited;
    expect(isRunning(first)).toBe(true);

    expect(await stop(scene.witness, "call_1", "sleep 600")).toBe("stopped");
    await first.exited;
  });
});

test("a command agy left running is stopped by the task agy made of its call", async () => {
  await inScene(PLAIN, async (scene) => {
    const twin = await launchCall(scene, {
      callId: "call_twin",
      command: "sleep 600",
      conversationId: "conv-9",
    });
    const child = await launchCall(scene, { callId: "call_bg", command: "sleep 600" });
    expect(await stop(scene.witness, `${CONVERSATION}/task-${STEP}`, "sleep 600")).toBe("stopped");
    await child.exited;
    expect(isRunning(twin)).toBe(true);
  });
});

test("a shell that replaced itself with exec is still the call's process", async () => {
  await inScene(PLAIN, async (scene) => {
    const child = await launchCall(scene, { callId: "call_exec", command: "exec sleep 600" });
    expect(await stop(scene.witness, "call_exec", "exec sleep 600")).toBe("stopped");
    await child.exited;
  });
});

test("a multi-line command with quotes is recorded for its own call", async () => {
  await inScene(PLAIN, async (scene) => {
    const command = "printf '%s\\n' \"it's\"\nsleep 600\n";
    const child = await launchCall(scene, { callId: "call_lines", command });
    expect(await stop(scene.witness, "call_lines", command)).toBe("stopped");
    await child.exited;
  });
});

test("the same command in two conversations at once is each its own call's", async () => {
  await inScene(PLAIN, async ({ witness, launch }) => {
    // Both hooks run before either launch, as a subagent's call beside its parent's can.
    await runHook(witness, commandCall("call_parent", "sleep 600"));
    await runHook(witness, commandCall("call_child", "sleep 600", OTHER_CONVERSATION));
    const child = launch("sleep 600", OTHER_CONVERSATION);
    const parent = launch("sleep 600");
    await recorded(witness, "call_parent");
    await recorded(witness, "call_child");

    expect(await stop(witness, "call_child", undefined)).toBe("stopped");
    await child.exited;
    expect(isRunning(parent)).toBe(true);
  });
});

test("a call that has ended is not running, and its neighbour with the same command is left alone", async () => {
  await inScene(PLAIN, async (scene) => {
    const ended = await launchCall(scene, { callId: "call_done", command: "sleep 600" });
    const neighbour = await launchCall(scene, { callId: "call_live", command: "sleep 600" });
    process.kill(-ended.pid, "SIGKILL");
    await ended.exited;

    expect(await stop(scene.witness, "call_done", "sleep 600")).toBe("none");
    expect(isRunning(neighbour)).toBe(true);
  });
});

test("what the command starts never meets the shim, and a shell nobody announced records nothing", async () => {
  await inScene(PLAIN, async (scene) => {
    const command = 'printf %s "$PATH"; bash -c true';
    const child = await launchCall(scene, { callId: "call_path", command });
    expect(await new Response(child.stdout).text()).toBe(Bun.env.PATH ?? "");

    await scene.launch("true").exited;
    const launches = await Array.fromAsync(new Bun.Glob("*").scan(`${scene.witness.dir}/launches`));
    expect(launches.sort()).toEqual(["call_path", `${CONVERSATION}-task-${STEP}`]);
  });
});

test("a command the hook announced is recorded only by the shell running that command", async () => {
  await inScene(PLAIN, async ({ witness, launch }) => {
    await runHook(witness, commandCall("call_real", "sleep 600"));
    await launch("true").exited;
    const real = launch("sleep 600");
    await recorded(witness, "call_real");
    expect(await stop(witness, "call_real", undefined)).toBe("stopped");
    await real.exited;
  });
});

test("the hook refuses agy's native schedule only for a session that runs schedules itself", async () => {
  const schedule = { conversationId: CONVERSATION, toolCall: { id: "call_s", name: "schedule", args: {} } };
  await inScene({ isScheduleDenied: true }, async ({ witness }) => {
    expect(await runHook(witness, schedule)).toEqual({
      decision: "deny",
      reason: expect.stringContaining("seatd_owned_schedules"),
    });
  });
  await inScene(PLAIN, async ({ witness }) => {
    expect(await runHook(witness, schedule)).toEqual({ decision: "allow" });
  });
});

test("a call the hook cannot read is allowed as it is", async () => {
  await inScene({ isScheduleDenied: true }, async ({ witness }) => {
    expect(await runHookOn(witness, "not json")).toEqual({ decision: "allow" });
  });
});

test("the witness's folder goes when the scene closes it", async () => {
  const hookFiles: string[] = [];
  await inScene(PLAIN, async ({ witness }) => {
    hookFiles.push(`${witness.dir}/.agents/hooks.json`);
    expect(await Bun.file(hookFiles[0] ?? "").exists()).toBe(true);
  });
  expect(hookFiles).toHaveLength(1);
  expect(await Bun.file(hookFiles[0] ?? "").exists()).toBe(false);
});
