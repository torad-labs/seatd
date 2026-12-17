import { type ManualPipeTimer, manualPipeTimer } from "../pipe/_manual-pipe-timer.ts";
import { updateParams } from "./_acp-agent-surface-rows.ts";
import { controlLine } from "./_acp-fake.ts";
import { createFakeWakeupWatch } from "./_acp-fake-stores.ts";
import { liveLaunch, startModelSession } from "./_acp-model-world.ts";
import type { ModelRun } from "./_acp-session-model.ts";
import { createQuietBridge, type QuietBridge, sdkServersOfInitialize } from "./_acp-session-quiet-bridge.ts";
import { promptCalls, readStepOf } from "./_acp-steer-scene.ts";
import type { JsonRecord } from "./acp.types.ts";
import { recordField, wireObject } from "./acp-json.policy.ts";

/*
 * One quiet-model run: the session model's run with `agy`'s transcript, the clock a turn waits on and Desktop's SDK
 * bridge, and what `agy` does on the transcript's side and in bursts over ACP. Every text `agy` streams is logged in
 * the trace as the session model logs it (`said`), before it is sent.
 */

/** The settle wait after a reply, on the run's clock; ACP's quiet ends a turn it opened in as long. */
const SETTLE_WAIT_MS = 2000;

interface QuietRun {
  readonly run: ModelRun;
  readonly clock: ManualPipeTimer;
  readonly transcript: ReturnType<typeof createFakeWakeupWatch>;
  readonly bridge: QuietBridge;
  /** How many of the live `agy`'s prompts its transcript says it read, and which launch that `agy` is. */
  readCount: number;
  readLaunch: number | undefined;
  /** Whether the transcript's last step is a reply and only ACP lines and time came after it. */
  isAfterReply: boolean;
  /** The message chunks ACP streamed since the transcript's last step: the reply the transcript then records. */
  streamed: string[];
  /** The transcript's last reply, in its own words, while ACP has said nothing since: what ACP may lag with. */
  echoable: string | undefined;
  /** Each reply the transcript recorded of more than one chunk ACP streamed, with those chunks. */
  readonly replies: Map<string, readonly string[]>;
  serial: number;
  /** Whether `agy`'s transcript is watched; without it, only a prompt's answer ends a turn. */
  readonly hasTranscript: boolean;
}

function startQuietRun(hasTranscript: boolean): QuietRun {
  const clock = manualPipeTimer();
  const transcript = createFakeWakeupWatch();
  const bridge = createQuietBridge();
  const world = startModelSession(undefined, {
    ...(hasTranscript && { wakeupWatch: transcript.port }),
    turnTimer: clock,
    // The session reads the time its waits run on: nothing it measures passes faster or slower than they do.
    now: clock.now,
    replySettleMs: SETTLE_WAIT_MS,
    unsolicitedIdleMs: SETTLE_WAIT_MS,
    startSdkBridge: bridge.start,
  });
  return {
    run: { world, messages: [], controls: [], lastAgentId: undefined, serial: 0 },
    clock,
    transcript,
    bridge,
    readCount: 0,
    readLaunch: undefined,
    isAfterReply: false,
    streamed: [],
    echoable: undefined,
    replies: new Map(),
    serial: 0,
    hasTranscript,
  };
}

function sendControl(quiet: QuietRun, id: string, request: JsonRecord): void {
  quiet.run.world.trace.push({ kind: "control", id, request });
  quiet.run.world.stdin.push(controlLine(id, request));
}

/** Desktop's `initialize`, naming its `ccd_session` server, so the session starts the SDK bridge. */
function initializeQuiet(quiet: QuietRun): void {
  sendControl(quiet, "desktop-init", { subtype: "initialize", ...sdkServersOfInitialize() });
}

function sayWaiting(quiet: QuietRun, isWaiting: boolean): void {
  quiet.serial += 1;
  sendControl(quiet, `waiting-${quiet.serial}`, { subtype: "set_message_waiting", waiting: isWaiting });
}

/** How many prompts the live `agy` was given; none when no `agy` is live. */
function givenCount(quiet: QuietRun): number {
  const launch = liveLaunch(quiet.run.world);
  if (launch === undefined) {
    return 0;
  }
  return promptCalls(launch.agent).length;
}

/** The transcript of the live `agy` records that it read every prompt it was given; a new `agy` has read none. */
function readPrompts(quiet: QuietRun): void {
  const launch = liveLaunch(quiet.run.world);
  if (launch === undefined) {
    return;
  }
  if (quiet.readLaunch !== launch.index) {
    quiet.readLaunch = launch.index;
    quiet.readCount = 0;
  }
  const given = promptCalls(launch.agent).length;
  for (let nth = quiet.readCount + 1; nth <= given; nth += 1) {
    quiet.transcript.emit(readStepOf(launch.agent, nth));
  }
  quiet.readCount = given;
}

/**
 * The live `agy` writes a step; one that is gone writes nothing. A step holds what ACP streamed of it, as `agy`'s do;
 * a reply ACP said none of holds words of its own, which ACP may then send late.
 */
function writeStep(quiet: QuietRun, isReply: boolean): void {
  if (liveLaunch(quiet.run.world) === undefined) {
    return;
  }
  quiet.serial += 1;
  const chunks = quiet.streamed.splice(0);
  let content = chunks.join("");
  quiet.echoable = undefined;
  if (isReply) {
    if (chunks.length === 0) {
      content = `[reply ${quiet.serial}]`;
      quiet.echoable = content;
    } else if (chunks.length > 1) {
      quiet.replies.set(content, chunks);
    }
    quiet.transcript.emit({ kind: "planner", thinking: "", content, toolCalls: [], usage: undefined });
    return;
  }
  // A step of calls holds what ACP streamed before them, as `agy`'s do.
  if (chunks.length > 1) {
    quiet.replies.set(content, chunks);
  }
  const call = { name: "run_command", input: wireObject([["CommandLine", `make step-${quiet.serial}`]]) };
  quiet.transcript.emit({ kind: "planner", thinking: "", content, toolCalls: [call], usage: undefined });
  quiet.transcript.emit({
    kind: "tool_result",
    status: "DONE",
    content: "done",
    backgroundTaskId: undefined,
    backgroundDescription: undefined,
  });
}

/** The live, opened `agy` streams `text` as a message chunk, logged before it is sent. */
function sayChunk(quiet: QuietRun, text: string): boolean {
  const launch = liveLaunch(quiet.run.world);
  if (launch === undefined || launch.opening.length > 0) {
    return false;
  }
  const params = updateParams("agent_message_chunk");
  quiet.run.world.trace.push({ kind: "update", launch: launch.index, update: "agent_message_chunk" });
  quiet.run.world.trace.push({ kind: "said", launch: launch.index, text });
  const update = { ...recordField(params, "update"), content: { type: "text", text } };
  launch.agent.emit({ jsonrpc: "2.0", method: "session/update", params: { ...params, update } });
  return true;
}

/** ACP sends, late, the reply the transcript wrote in its own words. It is not a new step's text. */
function echoReply(quiet: QuietRun): void {
  const text = quiet.echoable;
  quiet.echoable = undefined;
  if (text !== undefined) {
    sayChunk(quiet, text);
  }
}

/** `agy` streams `count` message chunks back to back, each with words of its own. */
function burst(quiet: QuietRun, count: number): void {
  for (let nth = 0; nth < count; nth += 1) {
    quiet.run.serial += 1;
    const text = `[burst ${quiet.run.serial}]`;
    if (sayChunk(quiet, text)) {
      quiet.streamed.push(text);
    }
  }
  quiet.echoable = undefined;
}

export type { QuietRun };
export {
  burst,
  echoReply,
  givenCount,
  initializeQuiet,
  readPrompts,
  SETTLE_WAIT_MS,
  sayWaiting,
  startQuietRun,
  writeStep,
};
