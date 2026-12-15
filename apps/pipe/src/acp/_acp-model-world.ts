import {
  type AgentReply,
  controlLine,
  createFakeAgy,
  createLineStream,
  createSessionHarness,
  type FakeAgy,
  type LineStream,
  ROSTER_RESULT,
  type SessionHarness,
} from "./_acp-fake.ts";
import { messageOfPrompt, type TraceEvent } from "./_acp-model-trace.ts";
import type { AcpAnswer, JsonRecord, JsonValue } from "./acp.types.ts";
import { describeError } from "./acp-error.policy.ts";
import { runAcpSession } from "./acp-session.service.ts";

/*
 * One Desktop session over the real `runAcpSession`, every edge in memory, for the generated session model and the
 * agent-surface sweep, with `canSteerTurns` on as the production deps set it (`acp-process.adapter.ts`). Each launch
 * of `agy` answers every request at once except `session/prompt`, which stays open until the test finishes or fails
 * it; a launch that exits or is closed ends its own open prompts, as a real `agy` channel does. Everything that
 * crosses an edge is logged in `trace`, in order. `settle` waits for quiescence without a clock: it yields to the
 * event loop until nothing observable changes.
 */

const MODEL_ARG = "--model=claude-antigravity--gem-4-neon";
/** No timer of the translator may fire inside a run: a run lasts milliseconds, and an hour is far past it. */
const NEVER_MS = 3_600_000;
/** Turns of the event loop that must pass with nothing new before the session counts as settled. */
const QUIET_TURNS = 3;
/** Past this many turns the session is busy forever, and the run says so instead of spinning. */
const MAX_SETTLE_TURNS = 5000;
/** What an `agy` that ended answers, and the harness's own, which is never launched. */
const ENDED: AcpAnswer = { kind: "ended" };

interface OpenPrompt {
  readonly prompt: number;
  readonly answer: PromiseWithResolvers<AcpAnswer>;
}

interface Launch {
  readonly index: number;
  readonly agent: FakeAgy;
  /** This launch's `session/prompt` requests it has not answered, oldest first. */
  readonly openPrompts: OpenPrompt[];
  isClosed: boolean;
  hasExited: boolean;
}

interface SessionEnd {
  isSettled: boolean;
}

interface ModelWorld {
  /** Every launch of `agy`, in order; only the last can be live. */
  readonly launches: Launch[];
  readonly trace: TraceEvent[];
  readonly harness: SessionHarness;
  readonly stdin: LineStream;
  readonly logs: string[];
  readonly end: SessionEnd;
  readonly session: Promise<void>;
  promptCount: number;
  isInputClosed: boolean;
}

type WorldCore = Pick<ModelWorld, "launches" | "trace" | "promptCount">;

function endPrompt(world: Pick<ModelWorld, "trace">, open: OpenPrompt, answer: AcpAnswer): void {
  world.trace.push({ kind: "prompt_end", prompt: open.prompt, ending: answer.kind });
  open.answer.resolve(answer);
}

function respondTo(
  world: WorldCore,
  launch: () => Launch,
  request: { readonly method: string; readonly params: JsonRecord },
): Promise<AcpAnswer> | AcpAnswer {
  const self = launch();
  if (self.isClosed || self.hasExited) {
    return ENDED;
  }
  if (request.method === "session/new") {
    return { kind: "result", result: ROSTER_RESULT };
  }
  if (request.method !== "session/prompt") {
    return { kind: "result", result: {} };
  }
  world.promptCount += 1;
  const open: OpenPrompt = { prompt: world.promptCount, answer: Promise.withResolvers<AcpAnswer>() };
  self.openPrompts.push(open);
  const message = messageOfPrompt(request.params);
  world.trace.push({ kind: "prompt", launch: self.index, prompt: open.prompt, message });
  return open.answer.promise;
}

/** One launch of `agy`. Closing it ends its own open prompts, as a real channel ends the requests it still holds. */
function launchAgy(world: WorldCore): FakeAgy {
  const index = world.launches.length;
  const base = createFakeAgy((method: string, params: JsonRecord): Promise<AcpAnswer> | AcpAnswer =>
    respondTo(world, () => launch, { method, params }),
  );
  const replied = (id: JsonValue): void => {
    world.trace.push({ kind: "reply", launch: index, id });
  };
  const agent: FakeAgy = {
    ...base,
    connection: {
      ...base.connection,
      respond: (id: JsonValue, result: JsonRecord): boolean => {
        replied(id);
        return base.connection.respond(id, result);
      },
      refuse: (id: JsonValue, failure: { readonly code: number; readonly message: string }): boolean => {
        replied(id);
        return base.connection.refuse(id, failure);
      },
      close: (): void => {
        launch.isClosed = true;
        for (const open of launch.openPrompts.splice(0)) {
          endPrompt(world, open, ENDED);
        }
        base.connection.close();
      },
    },
  };
  const launch: Launch = { index, agent, openPrompts: [], isClosed: false, hasExited: false };
  world.launches.push(launch);
  return agent;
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

function startModelSession(): ModelWorld {
  const core: WorldCore = { launches: [], trace: [], promptCount: 0 };
  const logs: string[] = [];
  // The harness's own `agy` is never launched: each launch below is an `agy` of its own, as a relaunch is.
  const harness = createSessionHarness({
    argv: [MODEL_ARG],
    agy: createFakeAgy((): AcpAnswer => ENDED),
    unsolicitedIdleMs: NEVER_MS,
    readSettleMs: 0,
  });
  const stdin = createLineStream();
  const running = runAcpSession(
    {
      ...harness.deps,
      writeLine: (line: JsonRecord): void => {
        harness.deps.writeLine(line);
        core.trace.push({ kind: "frame", line });
      },
      log: (line: string): void => {
        logs.push(line);
      },
      startAgy: () => Promise.resolve({ connection: launchAgy(core).connection, reason: "" }),
      canSteerTurns: true,
      replySettleMs: NEVER_MS,
      retryWaitMs: NEVER_MS,
      cancelTimeoutMs: NEVER_MS,
      mcpCallTimeoutMs: NEVER_MS,
    },
    stdin.iterable,
  );
  return { ...core, harness, stdin, logs, isInputClosed: false, ...sessionEndOf(running, core.trace) };
}

/** The launch of `agy` that can send: the last one, unless it exited or the session closed it. */
function liveLaunch(world: ModelWorld): Launch | undefined {
  const launch = world.launches.at(-1);
  if (launch === undefined || launch.isClosed || launch.hasExited) {
    return undefined;
  }
  return launch;
}

function liveAgent(world: ModelWorld): FakeAgy | undefined {
  return liveLaunch(world)?.agent;
}

/** `agy` exits on its own: its open prompts end, and its channel closes. */
function exitAgent(world: ModelWorld): void {
  const launch = liveLaunch(world);
  if (launch === undefined) {
    return;
  }
  launch.hasExited = true;
  world.trace.push({ kind: "exited", launch: launch.index });
  for (const open of launch.openPrompts.splice(0)) {
    endPrompt(world, open, ENDED);
  }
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
 * Yields to the event loop until nothing observable changes for a few turns in a row. Each turn runs every timer due
 * by then and the microtasks after it; no timer of the translator is due inside a run, so where this stops depends on
 * the operations alone, not on how fast the machine is.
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

/** The live `agy` answers its oldest open prompt, or every one. */
function answerPrompts(world: ModelWorld, answer: AcpAnswer, options: { readonly isAll: boolean }): void {
  const open = liveLaunch(world)?.openPrompts ?? [];
  let count = 1;
  if (options.isAll) {
    count = open.length;
  }
  for (const prompt of open.splice(0, count)) {
    endPrompt(world, prompt, answer);
  }
}

const END_TURN: AcpAnswer = { kind: "result", result: { stopReason: "end_turn" } };

function closeInput(world: ModelWorld): void {
  if (!world.isInputClosed) {
    world.isInputClosed = true;
    world.trace.push({ kind: "input_closed" });
    world.stdin.end();
  }
}

/**
 * Closes Desktop's input and lets the session end: `agy` finishes every prompt still open, as it would once its work
 * is done, until the session promise settles or no open prompt is left to finish.
 */
async function closeAndSettle(world: ModelWorld): Promise<void> {
  closeInput(world);
  await settle(world);
  while (!world.end.isSettled && (liveLaunch(world)?.openPrompts.length ?? 0) > 0) {
    answerPrompts(world, END_TURN, { isAll: true });
    await settle(world);
  }
}

function initialize(world: ModelWorld, requestId: string): void {
  world.stdin.push(controlLine(requestId, { subtype: "initialize" }));
}

export type { ModelWorld };
export {
  agentReplies,
  answerPrompts,
  closeAndSettle,
  closeInput,
  END_TURN,
  exitAgent,
  initialize,
  liveAgent,
  liveLaunch,
  settle,
  startModelSession,
};
