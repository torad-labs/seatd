import { hostProcesses } from "../composition/platform.ts";
import type { PipeTimer } from "../pipe/pipe-timer.service.ts";
import { createLineStream, createSessionHarness, findControlReply } from "./_acp-fake.ts";
import { createFakeAgy, type FakeAgy, ROSTER_RESULT, updateOf } from "./_acp-fake-connection.ts";
import { createFakeWakeupWatch } from "./_acp-fake-stores.ts";
import { interruptOver, sayOver, type Turns, type Wire } from "./_acp-launch-session-wire.ts";
import { here } from "./_acp-launch-stops-scene.ts";
import {
  announcedCommand,
  CONVERSATION,
  commandCall,
  inScene,
  type Launched,
  recorded,
  type Scene,
} from "./_acp-launch-witness-scene.ts";
import { type StopTask, stopTaskOver } from "./_acp-stop-question.ts";
import { waitUntil } from "./_acp-wait.ts";
import { beganStep } from "./_acp-wakeup-reports-scene.ts";
import type { AgentAnswer, JsonRecord } from "./acp.types.ts";
import { type WitnessLaunches, witnessLaunchesOf } from "./acp-command-stop.adapter.ts";
import { recordField, wireObject } from "./acp-json.policy.ts";
import { launchBindingsOf } from "./acp-launch-bindings.adapter.ts";
import { runAcpSession } from "./acp-session.service.ts";
import type { AgyNews } from "./agy-connection.types.ts";

/*
 * A session over one launch-witness scene (`_acp-launch-witness-scene.ts`), driven as `agy` answers its calls: the
 * real hook, shims and folders, real shells, and the connection's real command stop and launch bindings over the
 * scene's own witness. `agy`'s side of the wire is the fake at the edge; nothing of the session, the drawer or the
 * stop is given in its place. For `acp-launch-forget.service.integration.test.ts`,
 * `acp-launch-stop.service.integration.test.ts` and `acp-session-stop.service.integration.test.ts`.
 */

const COMMAND = "echo ready; exec sleep 30";
/** A stop given this long always sees a command end that does end, and answers as soon as it has. */
const UNTIL_SEEN_MS = 60_000;

/** The task `agy` makes of the call it announced at `step`. */
function taskOf(step: number): string {
  return `${CONVERSATION}/task-${step}`;
}

/** A task `agy` was asked to end is given this long to end. */
const UNCONFIRMED_AT_ONCE_MS = 20;

interface SessionScene {
  readonly scene: Scene;
  readonly agy: FakeAgy;
  /** Reports, as `agy`'s transcript does, that the task `agy` made of the call at `step` ended, well unless said. */
  endTask(step: number, status?: "completed" | "failed"): void;
  readonly emitted: readonly JsonRecord[];
  /** What the session logged, a line each. */
  readonly logs: readonly string[];
  /** Closes the connection's command stop, as the connection does when it closes: its watches see no more. */
  closeStops(): void;
  /** Desktop's `stop_task` of the row `taskId`, answered; a question it asks is answered with the choice given, if any. */
  stop: StopTask;
  /** Desktop's own line to the translator. */
  send(line: JsonRecord): void;
  /** How the task `agy` made of the call at `step` has ended, each time Desktop was told it had. */
  ends(step: number): readonly unknown[];
  /** How the rows Desktop was shown for a tool use have ended, each time it was told one had. */
  endsOf(toolUseId: string): readonly unknown[];
  /** Desktop interrupts the open turn, and `agy` ends that turn as cancelled. */
  interrupt(): Promise<void>;
  /** The person says something more, and `agy` holds that turn open too. */
  say(text: string): Promise<void>;
  /** Tells, as `agy`'s transcript does, that the call made at `step` goes on as a task running `command`. */
  tellRunning(step: number, command: string): void;
}

interface SessionSceneOptions {
  /** How long the connection's stop waits to see a command end; long enough to see any that does, unless given. */
  readonly observeMs?: number;
  /**
   * How long a command seen gone is left for `agy` to report its own outcome before its row ends. No wait unless
   * given: each test says which came first.
   */
  readonly stopSettleMs?: number;
  /** The clock the session's waits run on; the system's unless given. */
  readonly turnTimer?: PipeTimer | undefined;
}

/**
 * An `agy` that holds each turn open until the scene ends it, over the scene's own witness: the connection's real
 * stop, and its real launch bindings, as the channel gives a connection both (`acp-hook-edges.adapter.ts`).
 */
function servingAgy(
  launches: WitnessLaunches,
  options: { readonly turns: Turns; readonly witnessDir: string; log(line: string): void },
): FakeAgy {
  const agy = createFakeAgy(async (method) => {
    if (method === "open") {
      return { kind: "result", result: ROSTER_RESULT };
    }
    if (method === "prompt") {
      const turn = Promise.withResolvers<AgentAnswer>();
      options.turns.push(turn);
      return await turn.promise;
    }
    return { kind: "result", result: {} };
  }, launches);
  const bindings = launchBindingsOf({ dir: options.witnessDir }, (line: string): void => options.log(line));
  return { ...agy, connection: { ...agy.connection, bindings } };
}

/** What `agy`'s transcript tells of its tasks, and how Desktop was told their rows ended. */
function tasksOver(wire: Wire): Pick<SessionScene, "endTask" | "tellRunning" | "ends" | "endsOf"> {
  const endsOf = (toolUseId: string): readonly unknown[] =>
    wire.harness.emitted
      .filter((line) => line.subtype === "task_notification" && line.tool_use_id === toolUseId)
      .map((line) => line.status);
  return {
    endTask: (step: number, status: "completed" | "failed" = "completed"): void =>
      wire.transcript.emit({
        kind: "wakeup_message",
        sender: taskOf(step),
        taskId: taskOf(step),
        status,
        summary: `Command ${status}.`,
      }),
    tellRunning: (step: number, command: string): void =>
      wire.transcript.emit(beganStep(step, { name: taskOf(step), description: command })),
    ends: (step: number): readonly unknown[] => endsOf(taskOf(step)),
    endsOf,
  };
}

/** A Gemini session whose turns stay open, over the scene's own witness and the connection's real stop. */
async function inSessionScene(
  body: (world: SessionScene) => Promise<void>,
  options: SessionSceneOptions = {},
): Promise<void> {
  await inScene({ isScheduleDenied: false }, async (scene) => {
    const launches = witnessLaunchesOf({
      witnessDir: scene.witness.dir,
      facts: hostProcesses,
      origin: scene.witness.origin,
      host: here(),
      observeMs: options.observeMs ?? UNTIL_SEEN_MS,
    });
    const turns: Turns = [];
    const logs: string[] = [];
    const log = (line: string): void => {
      logs.push(line);
    };
    const agy = servingAgy(launches, { turns, witnessDir: scene.witness.dir, log });
    const transcript = createFakeWakeupWatch();
    const harness = createSessionHarness({
      argv: ["--model=claude-antigravity--gem-4-neon"],
      agy,
      wakeupWatch: transcript.port,
    });
    const stdin = createLineStream();
    const stopSettleMs = options.stopSettleMs ?? 0;
    const running = runAcpSession(
      {
        ...harness.deps,
        stopSettleMs,
        stopConfirmMs: UNCONFIRMED_AT_ONCE_MS,
        turnTimer: options.turnTimer,
        log,
      },
      stdin.iterable,
    );
    const wire: Wire = { harness, stdin, agy, turns, transcript };
    const say = sayOver(wire);
    await say("Serve");
    try {
      await body({
        scene,
        agy,
        emitted: harness.emitted,
        logs,
        closeStops: (): void => launches.close(),
        stop: stopTaskOver({ emitted: wire.harness.emitted, logs, send: stdin.push }),
        send: stdin.push,
        interrupt: interruptOver(wire),
        say,
        ...tasksOver(wire),
      });
    } finally {
      launches.close();
      for (const turn of turns) {
        turn.resolve({ kind: "result", result: { stopReason: "end_turn" } });
      }
      stdin.end();
      await running;
    }
  });
}

function commandRun(callId: string, command = COMMAND): AgyNews {
  return updateOf({
    sessionUpdate: "tool_call",
    toolCallId: callId,
    name: "run_command",
    title: command,
    kind: "execute",
    rawInput: wireObject([["CommandLine", command]]),
  });
}

function commandEnd(callId: string, text: string): AgyNews {
  return updateOf({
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

interface ForegroundCall {
  readonly callId: string;
  readonly step: number;
  readonly command: string;
}

interface BackgroundCall extends ForegroundCall {
  /** Its shell leads no process group of its own, so nothing shows which processes are the command's. */
  readonly isUngrouped?: boolean;
}

async function backgroundedAs(world: SessionScene, call: BackgroundCall): Promise<void> {
  const { callId, step, command } = call;
  world.agy.emit(commandRun(callId, command));
  world.agy.emit(
    commandEnd(
      callId,
      `Tool is running as a background task with task id: ${taskOf(step)}\nTask Description: ${command}`,
    ),
  );
  await waitUntil(() =>
    world.emitted.some((line) => line.subtype === "task_started" && line.tool_use_id === taskOf(step)),
  );
}

/** `agy` runs the call and answers it as a task, before its shell has read anything. */
async function backgrounded(world: SessionScene, callId: string, step: number): Promise<void> {
  await backgroundedAs(world, { callId, step, command: COMMAND });
}

/** The hook announces the call, `agy` answers it as a task, and its shell then runs the line the hook gave. */
async function served(world: SessionScene, call: BackgroundCall): Promise<Launched> {
  const line = await announcedCommand(world.scene.witness, {
    ...commandCall(call.callId, call.command),
    stepIdx: call.step,
  });
  await backgroundedAs(world, call);
  const shell = world.scene.launch(line, { isUngrouped: call.isUngrouped });
  await recorded(world.scene.witness, call.callId);
  return shell;
}

/** `agy` begins a command in the open turn: its hook is asked, the call is told, its shell runs. It is not answered. */
async function runningInForeground(world: SessionScene, call: ForegroundCall): Promise<Launched> {
  const { witness } = world.scene;
  const line = await announcedCommand(witness, {
    ...commandCall(call.callId, call.command),
    stepIdx: call.step,
  });
  world.agy.emit(commandRun(call.callId, call.command));
  await waitUntil(
    () =>
      world.emitted.some((frame) => frame.subtype === "task_started" && frame.tool_use_id === call.callId),
    "the call's row",
  );
  const shell = world.scene.launch(line);
  await recorded(witness, call.callId);
  return shell;
}

/** `agy` runs the call and it ends in the foreground, before its shell has read anything. */
async function endedInForeground(world: SessionScene, callId: string): Promise<void> {
  world.agy.emit(commandRun(callId));
  world.agy.emit(commandEnd(callId, "done"));
  await waitUntil(() =>
    world.emitted.some((line) => line.subtype === "task_notification" && line.tool_use_id === callId),
  );
}

/** The body of the reply to `requestId`. */
function replied(world: SessionScene, requestId: string): JsonRecord | undefined {
  return recordField(findControlReply(world.emitted, requestId), "response");
}

export type { SessionScene };
export {
  announced,
  backgrounded,
  COMMAND,
  commandEnd,
  commandRun,
  endedInForeground,
  inSessionScene,
  replied,
  runningInForeground,
  served,
  taskOf,
};
