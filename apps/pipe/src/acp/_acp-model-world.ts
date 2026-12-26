import { type ManualPipeTimer, manualPipeTimer } from "../pipe/_manual-pipe-timer.ts";
import { OWN_SERVER } from "./_acp-conformance-helpers.ts";
import { asksThePerson, playHook } from "./_acp-desktop-hook.ts";
import {
  controlLine,
  createLineStream,
  createSessionHarness,
  type LineStream,
  type SessionHarness,
} from "./_acp-fake.ts";
import { type AgentReply, createFakeAgy, type FakeAgy } from "./_acp-fake-connection.ts";
import { ENDED } from "./_acp-model-answers.ts";
import {
  argvOf,
  DEFAULT_FLAGS,
  type LaunchFlags,
  MODEL_ROSTER,
  MODEL_START_MS,
  MODEL_WAIT_MS,
} from "./_acp-model-config.ts";
import { deliver, endOpens, endTurn, startAgyIn } from "./_acp-model-launch.ts";
import type { Launch, LaunchWorld } from "./_acp-model-launch.types.ts";
import { readUnread } from "./_acp-model-questions.ts";
import { createModelReads } from "./_acp-model-reads.ts";
import { noteServed } from "./_acp-model-served.ts";
import type { TraceEvent } from "./_acp-model-trace.ts";
import type { AcpSessionDeps, AgentAnswer, JsonRecord } from "./acp.types.ts";
import { describeError } from "./acp-error.policy.ts";
import type { PressQueue } from "./acp-send-now.types.ts";
import { runAcpSession } from "./acp-session.service.ts";

/*
 * One Desktop session over the real `runAcpSession`, every edge in memory, for the generated session model and the
 * agent-surface sweep, each launch of `agy` one of `_acp-model-launch.ts`. Everything that crosses an edge is logged in
 * `trace`, in order.
 * `settle` waits for quiescence without a clock: it yields to the event loop until nothing observable changes.
 */

/** How long a card of the translator's own waits for Desktop's answer before it times out, as in the session itself. */
const OWN_CARD_WAIT_MS = 120_000;
/** Turns of the event loop that must pass with nothing new before the session counts as settled. */
const QUIET_TURNS = 3;
/** Past this many turns the session is busy forever, and the run says so instead of spinning. */
const MAX_SETTLE_TURNS = 5000;

/**
 * What a run may add to the session: `agy`'s transcript, the clock its turns wait on and the time it reads, how long a
 * reply settles, how long quiet takes to end a turn `agy` began itself, Desktop's SDK bridge, the Send now
 * table, and who the session's record is told to, as its own test gives it.
 */
type SessionExtras = Partial<
  Pick<
    AcpSessionDeps,
    | "wakeupWatch"
    | "now"
    | "replySettleMs"
    | "unsolicitedIdleMs"
    | "stopSettleMs"
    | "stopConfirmMs"
    | "startSdkBridge"
    | "sendNowRows"
    | "observeInteraction"
  >
> & {
  readonly turnTimer?: ManualPipeTimer | undefined;
};

interface SessionEnd {
  isSettled: boolean;
}

interface ModelWorld extends LaunchWorld {
  readonly harness: SessionHarness;
  readonly stdin: LineStream;
  readonly logs: string[];
  readonly end: SessionEnd;
  readonly session: Promise<void>;
  readonly timer: ManualPipeTimer;
  isInputClosed: boolean;
}

function sessionEndOf(
  running: Promise<void>,
  trace: TraceEvent[],
): { readonly end: SessionEnd; readonly session: Promise<void> } {
  const end: SessionEnd = { isSettled: false };
  const settled = (failure: string | undefined): void => {
    end.isSettled = true;
    trace.push({ kind: "settled", failure });
  };
  const session = running.then(
    (): void => settled(undefined),
    (error: unknown): void => settled(describeError(error)),
  );
  return { end, session };
}

/** A session Desktop launched with `flags`, with `extras` added to what the session is given. */
function observePress(trace: TraceEvent[]): NonNullable<AcpSessionDeps["observeSendNow"]> {
  return (id: string, snapshot: PressQueue): void => {
    const press = trace.findLast((event) => event.kind === "control" && event.id === id);
    if (press?.kind === "control") {
      press.atPress = snapshot;
    }
  };
}

function startModelSession(flags: LaunchFlags = DEFAULT_FLAGS, extras: SessionExtras = {}): ModelWorld {
  const core: LaunchWorld = {
    launches: [],
    trace: [],
    promptCount: 0,
    canStart: true,
    isOpenSlow: false,
    reads: createModelReads(),
  };
  const logs: string[] = [];
  const timer = extras.turnTimer ?? manualPipeTimer(MODEL_START_MS);
  // The harness's own `agy` is never launched: each launch below is an `agy` of its own, as a relaunch is.
  const harness = createSessionHarness({
    argv: argvOf(flags),
    agy: createFakeAgy((): AgentAnswer => ENDED),
    roster: MODEL_ROSTER,
    ownMcpServers: [OWN_SERVER],
    unsolicitedIdleMs: MODEL_WAIT_MS,
    readSettleMs: MODEL_WAIT_MS,
    wakeupWatch: core.reads.port,
  });
  const stdin = createLineStream();
  const running = runAcpSession(
    {
      ...harness.deps,
      writeLine: (line: JsonRecord): void => {
        harness.deps.writeLine(line);
        core.trace.push({ kind: "frame", line });
        playHook(stdin, line, asksThePerson);
      },
      log: (line: string): void => {
        logs.push(line);
        noteServed(core.trace, line);
      },
      observeSendNow: observePress(core.trace),
      startAgy: startAgyIn(core),
      replySettleMs: MODEL_WAIT_MS,
      retryWaitMs: MODEL_WAIT_MS,
      cancelTimeoutMs: MODEL_WAIT_MS,
      stopSettleMs: MODEL_WAIT_MS,
      stopConfirmMs: MODEL_WAIT_MS,
      mcpCallTimeoutMs: OWN_CARD_WAIT_MS,
      ...extras,
      turnTimer: timer,
      now: extras.now ?? timer.now,
    },
    stdin.iterable,
  );
  // The same object the launches write to, so what the model sets on the world (`canStart`) is what they read.
  return Object.assign(core, {
    harness,
    stdin,
    logs,
    timer,
    isInputClosed: false,
    ...sessionEndOf(running, core.trace),
  });
}

/** The launch of `agy` that can send: the last one, unless it exited or the session closed it. */
function liveLaunch(world: ModelWorld): Launch | undefined {
  const launch = world.launches.at(-1);
  if (launch === undefined || launch.isClosed || launch.hasExited) {
    return undefined;
  }
  return launch;
}

/** The launch of `agy` that can speak: a live one whose open was answered, as there is no session before that. */
function speakingLaunch(world: ModelWorld): Launch | undefined {
  const launch = liveLaunch(world);
  if (launch === undefined || launch.opening.length > 0) {
    return undefined;
  }
  return launch;
}

function liveAgent(world: ModelWorld): FakeAgy | undefined {
  return liveLaunch(world)?.agent;
}

/** `agy` exits on its own: an open it had not answered never is, what it told is read, and its turn ends unanswered. */
function exitAgent(world: ModelWorld): void {
  const launch = liveLaunch(world);
  if (launch === undefined) {
    return;
  }
  launch.hasExited = true;
  world.trace.push({ kind: "exited", launch: launch.index });
  endOpens(launch);
  deliver(world, launch);
  endTurn(world, launch, ENDED);
  launch.agent.closeIncoming();
}

function agentReplies(world: ModelWorld): readonly AgentReply[] {
  return world.launches.flatMap((launch) => launch.agent.replies);
}

function observedCount(world: ModelWorld): string {
  const calls = world.launches.reduce((count, launch) => count + launch.agent.calls.length, 0);
  return [world.trace.length, calls, world.logs.length, String(world.end.isSettled)].join("/");
}

/**
 * Yields to the event loop until nothing observable changes for a few turns in a row. Each turn runs the microtasks
 * after it; the translator's waits are on the manual clock and fire only when an operation advances it, so where this
 * stops depends on the operations alone, not on how fast the machine is.
 */
async function settle(world: ModelWorld): Promise<void> {
  let last = observedCount(world);
  let quiet = 0;
  for (let turn = 0; turn < MAX_SETTLE_TURNS; turn += 1) {
    await Bun.sleep(0);
    const now = observedCount(world);
    if (now === last) {
      quiet += 1;
      if (quiet >= QUIET_TURNS) {
        return;
      }
    } else {
      quiet = 0;
      last = now;
    }
  }
  throw new Error(`the session never went quiet within ${MAX_SETTLE_TURNS} turns of the event loop`);
}

/** The live `agy` ends the turn it is in with `answer`, once the translator has read all it told. */
function finishPrompt(world: ModelWorld, answer: AgentAnswer): void {
  const launch = liveLaunch(world);
  if (launch !== undefined) {
    deliver(world, launch);
    endTurn(world, launch, answer);
  }
}

/** The translator reads what the live `agy` has told so far. */
function deliverAnswers(world: ModelWorld): void {
  const launch = liveLaunch(world);
  if (launch !== undefined) {
    deliver(world, launch);
  }
}

function isHolding(world: ModelWorld): boolean {
  const launch = liveLaunch(world);
  if (launch === undefined) {
    return false;
  }
  return launch.running.length + launch.unread.length + launch.opening.length > 0;
}

/** Desktop closes its input; the translator has read what the live `agy` asked before then. */
function closeInput(world: ModelWorld): void {
  const launch = liveLaunch(world);
  if (launch !== undefined) {
    readUnread(launch);
  }
  if (!world.isInputClosed) {
    world.isInputClosed = true;
    world.trace.push({ kind: "input_closed" });
    world.stdin.end();
  }
}

function initialize(world: ModelWorld, requestId: string): void {
  world.stdin.push(controlLine(requestId, { subtype: "initialize" }));
}

export type { ModelWorld, SessionExtras };
export {
  agentReplies,
  closeInput,
  deliverAnswers,
  exitAgent,
  finishPrompt,
  initialize,
  isHolding,
  liveAgent,
  liveLaunch,
  OWN_CARD_WAIT_MS,
  settle,
  speakingLaunch,
  startModelSession,
};
