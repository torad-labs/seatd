import { cliFrameKeyOf } from "../pipe/pipe-protocol-corpus.policy.ts";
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
import type { AcpAnswer, JsonRecord } from "./acp.types.ts";
import { describeError } from "./acp-error.policy.ts";
import { recordField, stringField } from "./acp-json.policy.ts";
import { runAcpSession } from "./acp-session.service.ts";

/*
 * One Desktop session over the real `runAcpSession`, every edge in memory, for the generated session model and the
 * agent-surface sweep. `agy` answers every request at once except `session/prompt`, which stays open until the test
 * finishes or fails it, and closing the connection ends every open request as a real `agy` channel does. `settle`
 * waits for quiescence without a clock: it yields to the event loop until nothing observable changes.
 */

const MODEL_ARG = "--model=claude-antigravity--gem-4-neon";
/** No timer of the translator may fire inside a run: a run lasts milliseconds, and an hour is far past it. */
const NEVER_MS = 3_600_000;
/** Turns of the event loop that must pass with nothing new before the session counts as settled. */
const QUIET_TURNS = 3;
/** Past this many turns the session is busy forever, and the run says so instead of spinning. */
const MAX_SETTLE_TURNS = 5000;
/** What the harness's own `agy`, which is never launched, would answer. */
const NEVER_LAUNCHED: AcpAnswer = { kind: "ended" };

interface SessionEnd {
  isSettled: boolean;
  /** How many lines Desktop had been sent when the session promise settled. */
  linesAtSettle: number | undefined;
  failure: string | undefined;
}

interface ModelWorld {
  /** Every `agy` the session launched, in order; only the last can be live. */
  readonly agents: FakeAgy[];
  readonly closedAgents: Set<FakeAgy>;
  readonly harness: SessionHarness;
  readonly stdin: LineStream;
  /** `session/prompt` requests `agy` has not answered, oldest first. */
  readonly openPrompts: PromiseWithResolvers<AcpAnswer>[];
  readonly logs: string[];
  readonly end: SessionEnd;
  readonly session: Promise<void>;
}

/** One launch of `agy`. Closing it ends its open prompts, as a real channel ends the requests it still holds. */
function launchAgy(world: Pick<ModelWorld, "agents" | "closedAgents" | "openPrompts">): FakeAgy {
  const { openPrompts } = world;
  const base = createFakeAgy((method: string): Promise<AcpAnswer> | AcpAnswer => {
    if (method === "session/new") {
      return { kind: "result", result: ROSTER_RESULT };
    }
    if (method === "session/prompt") {
      const prompt = Promise.withResolvers<AcpAnswer>();
      openPrompts.push(prompt);
      return prompt.promise;
    }
    return { kind: "result", result: {} };
  });
  const agent: FakeAgy = {
    ...base,
    connection: {
      ...base.connection,
      close: (): void => {
        world.closedAgents.add(agent);
        for (const prompt of openPrompts.splice(0)) {
          prompt.resolve({ kind: "ended" });
        }
        base.connection.close();
      },
    },
  };
  world.agents.push(agent);
  return agent;
}

function sessionEndOf(
  running: Promise<void>,
  emitted: readonly JsonRecord[],
): { readonly end: SessionEnd; readonly session: Promise<void> } {
  const end: SessionEnd = { isSettled: false, linesAtSettle: undefined, failure: undefined };
  const settled = (failure: string | undefined): void => {
    end.isSettled = true;
    end.linesAtSettle = emitted.length;
    end.failure = failure;
  };
  const session = running.then(
    (): void => settled(undefined),
    (error: unknown): void => settled(describeError(error)),
  );
  return { end, session };
}

function startModelSession(): ModelWorld {
  const launched: Pick<ModelWorld, "agents" | "closedAgents" | "openPrompts"> = {
    agents: [],
    closedAgents: new Set(),
    openPrompts: [],
  };
  const logs: string[] = [];
  // The harness's own `agy` is never launched: each launch below is an `agy` of its own, as a relaunch is.
  const harness = createSessionHarness({
    argv: [MODEL_ARG],
    agy: createFakeAgy((): AcpAnswer => NEVER_LAUNCHED),
    unsolicitedIdleMs: NEVER_MS,
    readSettleMs: 0,
  });
  const stdin = createLineStream();
  const running = runAcpSession(
    {
      ...harness.deps,
      log: (line: string): void => {
        logs.push(line);
      },
      startAgy: () => Promise.resolve({ connection: launchAgy(launched).connection, reason: "" }),
      replySettleMs: NEVER_MS,
      retryWaitMs: NEVER_MS,
      cancelTimeoutMs: NEVER_MS,
      mcpCallTimeoutMs: NEVER_MS,
    },
    stdin.iterable,
  );
  return { ...launched, harness, stdin, logs, ...sessionEndOf(running, harness.emitted) };
}

/** The `agy` that can send: the last one launched, unless the session closed it; none before the first launch. */
function liveAgent(world: ModelWorld): FakeAgy | undefined {
  const agent = world.agents.at(-1);
  if (agent === undefined || world.closedAgents.has(agent)) {
    return undefined;
  }
  return agent;
}

function agentReplies(world: ModelWorld): readonly AgentReply[] {
  return world.agents.flatMap((agent) => agent.replies);
}

function agentCalls(world: ModelWorld): number {
  return world.agents.reduce((count, agent) => count + agent.calls.length, 0);
}

function observedCount(world: ModelWorld): string {
  const { harness, end, openPrompts } = world;
  return [
    harness.emitted.length,
    agentCalls(world),
    agentReplies(world).length,
    openPrompts.length,
    world.logs.length,
    String(end.isSettled),
  ].join("/");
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

/** `agy` answers its oldest open prompt, or every one. */
function answerPrompts(world: ModelWorld, answer: AcpAnswer, options: { readonly isAll: boolean }): void {
  let count = 1;
  if (options.isAll) {
    count = world.openPrompts.length;
  }
  for (const prompt of world.openPrompts.splice(0, count)) {
    prompt.resolve(answer);
  }
}

const END_TURN: AcpAnswer = { kind: "result", result: { stopReason: "end_turn" } };

/**
 * Closes Desktop's input and lets the session end: `agy` finishes every prompt still open, as it would once its work
 * is done, until the session promise settles or no open prompt is left to finish.
 */
async function closeAndSettle(world: ModelWorld): Promise<void> {
  world.stdin.end();
  await settle(world);
  while (!world.end.isSettled && world.openPrompts.length > 0) {
    answerPrompts(world, END_TURN, { isAll: true });
    await settle(world);
  }
}

/** A Desktop-bound line's contract key: `control_request:<subtype>` for a request, else the contract's frame key. */
function frameKeyOf(line: JsonRecord): string {
  if (stringField(line, "type") === "control_request") {
    return `control_request:${stringField(recordField(line, "request"), "subtype") ?? "?"}`;
  }
  return cliFrameKeyOf(line) ?? "?";
}

function initialize(world: ModelWorld, requestId: string): void {
  world.stdin.push(controlLine(requestId, { subtype: "initialize" }));
}

export type { ModelWorld };
export {
  agentReplies,
  answerPrompts,
  closeAndSettle,
  END_TURN,
  frameKeyOf,
  initialize,
  liveAgent,
  settle,
  startModelSession,
};
