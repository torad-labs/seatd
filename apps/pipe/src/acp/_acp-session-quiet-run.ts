import { type ManualPipeTimer, manualPipeTimer } from "../pipe/_manual-pipe-timer.ts";
import { updateRecord } from "./_acp-agent-surface-rows.ts";
import { controlLine } from "./_acp-fake.ts";
import { updateOf } from "./_acp-fake-connection.ts";
import { createFakeWakeupWatch } from "./_acp-fake-stores.ts";
import { DEFAULT_FLAGS, MODEL_START_MS } from "./_acp-model-config.ts";
import { resultOf, type Trace } from "./_acp-model-trace.ts";
import { liveLaunch, startModelSession } from "./_acp-model-world.ts";
import type { ModelRun } from "./_acp-session-model.ts";
import { createQuietBridge, type QuietBridge, sdkServersOfInitialize } from "./_acp-session-quiet-bridge.ts";
import { desktopViewOf } from "./_acp-session-quiet-checks.ts";
import { promptCalls, readStepOf } from "./_acp-steer-scene.ts";
import type { JsonRecord, WakeupWatchPort } from "./acp.types.ts";
import { wireObject } from "./acp-json.policy.ts";

/*
 * One quiet-model run: the session model's run with `agy`'s transcript, the clock a turn waits on and Desktop's SDK
 * bridge, and what `agy` does on the transcript's side and in chunks of a few words through the driver. Every text
 * `agy` streams is logged in the trace as the session model logs it (`said`), before it is sent; the driver's copy of
 * a reply is not new text, and is logged as an update alone.
 */

/** The settle wait after a reply, on the run's clock; the driver's quiet ends a turn it opened in as long. */
const SETTLE_WAIT_MS = 2000;
/** The words chunks are said in: none is made of others, so a reply of several is told from any one of them. */
const QUIET_WORDS = ["The ", "tests ", "passed."] as const;
/** The reply `agy`'s transcript writes in its own words: it begins as replies of `QUIET_WORDS` begin. */
const OWN_REPLY = ["The ", "tests ", "are running."] as const;
interface QuietRun {
  readonly run: ModelRun;
  readonly clock: ManualPipeTimer;
  readonly transcript: ReturnType<typeof createFakeWakeupWatch>;
  readonly bridge: QuietBridge;
  /** How many of the live `agy`'s prompts its transcript says it read, and which launch that `agy` is. */
  readCount: number;
  readLaunch: number | undefined;
  /** Whether the transcript's last step is a reply and only driver lines and time came after it. */
  isAfterReply: boolean;
  /** The message chunks the driver streamed since the transcript's last step: the reply the transcript then records. */
  streamed: string[];
  /**
   * Whether the transcript wrote a person's reply in its own words, the driver having said none of it, and nothing
   * has come since that ends what the driver owes of it. Such a reply is the one copy the translator awaits, and new
   * words said meanwhile could be that copy's start, as a thought could be the ended turn's: no capture shows the
   * driver behind its transcript, so the model says and thinks none then. What the translator does with them is
   * `acp-wakeup-owed-copy.service.test.ts`.
   */
  isReplyOwed: boolean;
  /**
   * Whether the transcript's last step is a person's reply in its own words, read after their prompt, and nothing but
   * time came since: the driver may still send its copy once their turn ended.
   */
  isEchoable: boolean;
  /** Each reply the transcript recorded of more than one chunk the driver streamed, with those chunks. */
  readonly replies: Map<string, readonly string[]>;
  serial: number;
  /** Whether `agy`'s transcript is watched; without it, only a prompt's answer ends a turn. */
  readonly hasTranscript: boolean;
}

/** The transcript the session watches: this run's own, or none, in place of the model's (`_acp-model-reads.ts`). */
function watchedTranscript(
  hasTranscript: boolean,
  transcript: QuietRun["transcript"],
): WakeupWatchPort | undefined {
  if (hasTranscript) {
    return transcript.port;
  }
  return undefined;
}

/** A run with `agy`'s transcript watched or not. */
function startQuietRun(hasTranscript: boolean): QuietRun {
  const clock = manualPipeTimer(MODEL_START_MS);
  const transcript = createFakeWakeupWatch();
  const bridge = createQuietBridge();
  const world = startModelSession(DEFAULT_FLAGS, {
    wakeupWatch: watchedTranscript(hasTranscript, transcript),
    turnTimer: clock,
    // The session reads the time its waits run on: nothing it measures passes faster or slower than they do.
    now: clock.now,
    replySettleMs: SETTLE_WAIT_MS,
    unsolicitedIdleMs: SETTLE_WAIT_MS,
    startSdkBridge: bridge.start,
  });
  return {
    run: { world, messages: [], controls: [], serial: 0 },
    clock,
    transcript,
    bridge,
    readCount: 0,
    readLaunch: undefined,
    isAfterReply: false,
    streamed: [],
    isReplyOwed: false,
    isEchoable: false,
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
 * The live `agy` writes a step; one that is gone writes nothing. A step holds what the driver streamed of it, as
 * `agy`'s do; a reply the driver said none of holds words of its own, which the driver may then send late.
 */
function writeStep(quiet: QuietRun, isReply: boolean): void {
  if (liveLaunch(quiet.run.world) === undefined) {
    return;
  }
  quiet.serial += 1;
  const chunks = quiet.streamed.splice(0);
  let content = chunks.join("");
  quiet.isEchoable = false;
  if (isReply) {
    if (chunks.length === 0) {
      content = OWN_REPLY.join("");
      // A copy still owed stays owed past a step the translator passes over while `agy` holds the prompt.
      quiet.isReplyOwed = quiet.isReplyOwed || desktopViewOf(quiet.run.world.trace).personTurn !== undefined;
      const isAllRead =
        quiet.readLaunch === liveLaunch(quiet.run.world)?.index && quiet.readCount === givenCount(quiet);
      quiet.isEchoable =
        isAllRead &&
        isSilentSinceAnEnd(quiet.run.world.trace) &&
        desktopViewOf(quiet.run.world.trace).personTurn !== undefined;
    } else if (chunks.length > 1) {
      quiet.replies.set(content, chunks);
    }
    quiet.transcript.emit({ kind: "planner", thinking: "", content, toolCalls: [], usage: undefined });
    return;
  }
  // A step of calls holds what the driver streamed before them, as `agy`'s do.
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

/**
 * Whether the driver said no text since Desktop was last told a turn ended: a reply the transcript then writes in its
 * own words was drawn whole from it, and the driver owes all of it.
 */
function isSilentSinceAnEnd(trace: Trace): boolean {
  const endedAt = trace.findLastIndex(
    (event) => event.kind === "frame" && resultOf(event.line) !== undefined,
  );
  return !trace.slice(endedAt + 1).some((event) => event.kind === "said");
}

/** The live, opened `agy` streams `text` as a message chunk, logged before it is sent, as said unless `isCopy`. */
function sayChunk(quiet: QuietRun, text: string, isCopy = false): boolean {
  const launch = liveLaunch(quiet.run.world);
  if (launch === undefined || launch.opening.length > 0) {
    return false;
  }
  quiet.run.world.trace.push({ kind: "update", launch: launch.index, update: "agent_message_chunk" });
  if (!isCopy) {
    quiet.run.world.trace.push({ kind: "said", launch: launch.index, text });
  }
  const update = { ...updateRecord("agent_message_chunk"), content: { type: "text", text } };
  launch.agent.emit(updateOf(update));
  return true;
}

/** `agy` streams one of `QUIET_WORDS`, a chunk of the step it is in. */
function sayWord(quiet: QuietRun, word: number): void {
  const text = QUIET_WORDS[word % QUIET_WORDS.length] ?? "";
  if (sayChunk(quiet, text)) {
    quiet.streamed.push(text);
  }
}

/**
 * The driver sends, late, the person's reply the transcript wrote in its own words, chunk by chunk, once their turn
 * ended at it. It is not new text.
 */
function echoReply(quiet: QuietRun): void {
  if (!quiet.isEchoable || desktopViewOf(quiet.run.world.trace).personTurn !== undefined) {
    return;
  }
  quiet.isEchoable = false;
  quiet.isReplyOwed = false;
  for (const text of OWN_REPLY) {
    sayChunk(quiet, text, true);
  }
}

export type { QuietRun };
export {
  echoReply,
  givenCount,
  initializeQuiet,
  OWN_REPLY,
  readPrompts,
  SETTLE_WAIT_MS,
  sayWaiting,
  sayWord,
  startQuietRun,
  writeStep,
};
