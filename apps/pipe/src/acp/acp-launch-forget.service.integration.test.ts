import { afterAll, expect, test } from "bun:test";
import {
  controlLine,
  createFakeAgy,
  createLineStream,
  createSessionHarness,
  type FakeAgy,
  findControlReply,
  ROSTER_RESULT,
  taskRowId,
  updateEnvelope,
} from "./_acp-fake.ts";
import { createFakeWakeupWatch } from "./_acp-fake-stores.ts";
import { attributedPid } from "./_acp-launch-attribution.ts";
import {
  announcedCommand,
  CONVERSATION,
  commandCall,
  inScene,
  launchesIn,
  recorded,
  type Scene,
  type SceneOptions,
  STEP,
  waitReady,
} from "./_acp-launch-witness-scene.ts";
import { endOwned } from "./_acp-owned-processes.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { AcpAnswer, JsonRecord } from "./acp.types.ts";
import { witnessLaunchesOf } from "./acp-command-stop.adapter.ts";
import { wireObject } from "./acp-json.policy.ts";
import { runAcpSession } from "./acp-session.service.ts";
import type { CommandStopTarget } from "./acp-session-deps.types.ts";

/*
 * What a call's launch stays bound to, driven through the session as `agy` answers its calls, with the real hook,
 * shims and folders. The hook gives each call its own tagged command line, and a shell that runs that line is the
 * call's, whenever it reads: after the call ended in the foreground, after `agy` answered it as a task, after that
 * task ended, beside alike calls. Nothing the session hears of a call takes its launch back.
 */

// A scene whose test Bun timed out never reached its `finally`: the file's own scope ends what it left.
afterAll(endOwned);

const COMMAND = "echo ready; exec sleep 30";
const PLAIN: SceneOptions = { isScheduleDenied: false };

/** The task `agy` makes of the call it announced at `step`. */
function taskOf(step: number): string {
  return `${CONVERSATION}/task-${step}`;
}

interface SessionScene {
  readonly scene: Scene;
  readonly agy: FakeAgy;
  /** Reports, as `agy`'s transcript does, that the task `agy` made of the call at `step` ended. */
  endTask(step: number): void;
  readonly emitted: readonly JsonRecord[];
  /** Desktop's `stop_task` of `taskId`, answered. */
  stop(taskId: string): Promise<JsonRecord | undefined>;
}

/** A Gemini session whose one turn stays open, over the scene's own witness. */
async function inSessionScene(body: (world: SessionScene) => Promise<void>): Promise<void> {
  await inScene(PLAIN, async (scene) => {
    const prompted = Promise.withResolvers<undefined>();
    const turnEnd = Promise.withResolvers<AcpAnswer>();
    const agy = createFakeAgy(
      async (method) => {
        if (method === "session/new") {
          return { kind: "result", result: ROSTER_RESULT };
        }
        if (method === "session/prompt") {
          prompted.resolve(undefined);
          return await turnEnd.promise;
        }
        return { kind: "result", result: {} };
      },
      {
        stopCommand: (target: CommandStopTarget) =>
          witnessLaunchesOf({ rootPid: process.pid, witnessDir: scene.witness.dir }).stopCommand(target),
      },
    );
    const transcript = createFakeWakeupWatch();
    const harness = createSessionHarness({
      argv: ["--model=claude-antigravity--gem-4-neon"],
      agy,
      wakeupWatch: transcript.port,
    });
    const stdin = createLineStream();
    const running = runAcpSession(harness.deps, stdin.iterable);
    stdin.push({ type: "user", uuid: "u-1", message: { role: "user", content: "Serve" } });
    await prompted.promise;
    const endTask = (step: number): void =>
      transcript.emit({
        kind: "wakeup_message",
        sender: taskOf(step),
        taskId: taskOf(step),
        status: "completed",
        summary: "Command exited with code 0.",
      });
    const stop = async (taskId: string): Promise<JsonRecord | undefined> => {
      const id = `stop-${taskId}`;
      stdin.push(
        controlLine(
          id,
          wireObject([
            ["subtype", "stop_task"],
            ["task_id", taskId],
          ]),
        ),
      );
      await waitUntil(() => findControlReply(harness.emitted, id) !== undefined, `the reply to ${id}`);
      return findControlReply(harness.emitted, id);
    };
    try {
      await body({ scene, agy, endTask, emitted: harness.emitted, stop });
    } finally {
      turnEnd.resolve({ kind: "result", result: { stopReason: "end_turn" } });
      stdin.end();
      await running;
    }
  });
}

function commandRun(callId: string): JsonRecord {
  return updateEnvelope({
    sessionUpdate: "tool_call",
    toolCallId: callId,
    name: "run_command",
    title: COMMAND,
    kind: "execute",
    rawInput: wireObject([["CommandLine", COMMAND]]),
  });
}

function commandEnd(callId: string, text: string): JsonRecord {
  return updateEnvelope({
    sessionUpdate: "tool_call_update",
    toolCallId: callId,
    status: "completed",
    content: [{ type: "content", content: { type: "text", text } }],
  });
}

/** The hook announces `callId` at `step`, and answers with the command line `agy` must run for it. */
function announced(world: SessionScene, callId: string, step: number): Promise<string> {
  return announcedCommand(world.scene.witness, { ...commandCall(callId, COMMAND), stepIdx: step });
}

/** `agy` runs the call and answers it as a task, before its shell has read anything. */
async function backgrounded(world: SessionScene, callId: string, step: number): Promise<void> {
  world.agy.emit(commandRun(callId));
  world.agy.emit(
    commandEnd(
      callId,
      `Tool is running as a background task with task id: ${taskOf(step)}\nTask Description: ${COMMAND}`,
    ),
  );
  await waitUntil(() =>
    world.emitted.some((line) => line.subtype === "task_started" && line.tool_use_id === taskOf(step)),
  );
}

/** `agy` runs the call and it ends in the foreground, before its shell has read anything. */
async function endedInForeground(world: SessionScene, callId: string): Promise<void> {
  world.agy.emit(commandRun(callId));
  world.agy.emit(commandEnd(callId, "done"));
  await waitUntil(() =>
    world.emitted.some((line) => line.subtype === "task_notification" && line.tool_use_id === callId),
  );
}

test("a shell that reads after its call ended in the foreground is still its call's", async () => {
  await inSessionScene(async (world) => {
    const line = await announced(world, "call-a", STEP);
    await endedInForeground(world, "call-a");
    const shell = world.scene.launch(line);
    await waitReady(shell);
    await recorded(world.scene.witness, "call-a");
    expect(launchesIn(world.scene.witness, "call-a", taskOf(STEP))).toEqual(["call-a", taskOf(STEP)]);
    expect(attributedPid(world.scene.witness, "call-a")).toBe(shell.pid);
  });
});

test("a shell that reads after agy left its command running as a task is still its call's", async () => {
  await inSessionScene(async (world) => {
    const line = await announced(world, "call-a", STEP);
    await backgrounded(world, "call-a", STEP);
    const shell = world.scene.launch(line);
    await waitReady(shell);
    await recorded(world.scene.witness, "call-a");
    expect(launchesIn(world.scene.witness, "call-a", taskOf(STEP))).toEqual(["call-a", taskOf(STEP)]);
    expect(attributedPid(world.scene.witness, taskOf(STEP))).toBe(shell.pid);
  });
});

test("a shell that reads after its task already ended is still its call's", async () => {
  await inSessionScene(async (world) => {
    const line = await announced(world, "call-a", STEP);
    await backgrounded(world, "call-a", STEP);
    world.endTask(STEP);
    await waitUntil(() =>
      world.emitted.some(
        (entry) => entry.subtype === "task_notification" && entry.tool_use_id === taskOf(STEP),
      ),
    );
    const shell = world.scene.launch(line);
    await waitReady(shell);
    await recorded(world.scene.witness, "call-a");
    expect(attributedPid(world.scene.witness, "call-a")).toBe(shell.pid);
  });
});

test("alike calls keep each its own shell, whatever order they read in and whatever ends before or after", async () => {
  await inSessionScene(async (world) => {
    const { scene } = world;
    const lineA = await announced(world, "call-a", STEP);
    const lineC = await announced(world, "call-c", STEP + 1);
    await backgrounded(world, "call-a", STEP);
    // C's shell reads before A's, though A was announced first and A's task is already reported.
    const shellC = scene.launch(lineC);
    const shellA = scene.launch(lineA);
    await Promise.all([waitReady(shellC), waitReady(shellA)]);
    await Promise.all([recorded(scene.witness, "call-a"), recorded(scene.witness, "call-c")]);
    world.agy.emit(commandRun("call-c"));
    world.agy.emit(commandEnd("call-c", "done"));
    world.endTask(STEP);
    // A call announced after all that, alike, is bound just as the first two were.
    const lineD = await announced(world, "call-d", STEP + 2);
    const shellD = scene.launch(lineD);
    await waitReady(shellD);
    await recorded(scene.witness, "call-d");
    expect(attributedPid(scene.witness, "call-a")).toBe(shellA.pid);
    expect(attributedPid(scene.witness, taskOf(STEP))).toBe(shellA.pid);
    expect(attributedPid(scene.witness, "call-c")).toBe(shellC.pid);
    expect(attributedPid(scene.witness, "call-d")).toBe(shellD.pid);
  });
});

test("a witnessed command started as a background task is stopped, and the shell ends", async () => {
  await inSessionScene(async (world) => {
    const line = await announced(world, "call-a", STEP);
    await backgrounded(world, "call-a", STEP);
    const shell = world.scene.launch(line);
    await waitReady(shell);
    await recorded(world.scene.witness, "call-a");
    expect(await world.stop(taskRowId(world.emitted, taskOf(STEP)))).toMatchObject({
      response: { subtype: "success" },
    });
    await shell.exited;
    expect(shell.signalCode).toBe("SIGTERM");
    world.endTask(STEP);
    await waitUntil(() =>
      world.emitted.some(
        (entry) =>
          entry.subtype === "task_notification" &&
          entry.tool_use_id === taskOf(STEP) &&
          entry.status === "stopped",
      ),
    );
  });
});
