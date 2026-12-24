import { emitText } from "./_acp-end-turn-helpers.ts";
import { controlLine, createLineStream, createSessionHarness, type LineStream } from "./_acp-fake.ts";
import { createFakeAgy, type FakeAgy, ROSTER_RESULT } from "./_acp-fake-connection.ts";
import { countedWakeup } from "./_acp-interaction-edges.ts";
import { promptCalls, readStepOf } from "./_acp-steer-scene.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { AcpSessionMapping, AgentAnswer } from "./acp.types.ts";
import { runAcpSession } from "./acp-session.service.ts";

/*
 * The scene of the peer recovery tests: a Claude conversation whose bridge died after it gave `agy` a peer message and
 * before it showed it, opened again on the real session, so that the turn that opens it is handed the message.
 */

const RESUME_ARGV: readonly string[] = ["--resume=claude-sess-99", "--model=claude-antigravity--gem-4-neon"];
const FINISHED: AgentAnswer = {
  kind: "result",
  result: { stopReason: "end_turn", usage: { inputTokens: 10, outputTokens: 2 } },
};
/** How long a reply waits for `agy` to finish the turn before it ends the turn itself, or for another try at it. */
const REPLY_SETTLE_MS = 5;
const PEER_WORDS = "the cache is stale";
const UNANSWERED = "Unanswered messages";

const INTERRUPTED = [
  JSON.stringify({ type: "user", uuid: "prior-u1", message: { role: "user", content: "We are debugging." } }),
  JSON.stringify({
    type: "queue-operation",
    operation: "enqueue",
    commandUuid: "p-1",
    content: PEER_WORDS,
    origin: { kind: "peer", from: "builder" },
  }),
  JSON.stringify({ type: "queue-operation", operation: "dequeue", commandUuid: "p-1" }),
  JSON.stringify({
    type: "assistant",
    uuid: "prior-a1",
    message: { role: "assistant", content: [{ type: "text", text: "Checking the build." }] },
  }),
].join("\n");

/** An `agy` that refuses every resume, so each open is a conversation that holds nothing, unless it `canResume`. */
function createAgy(
  answer: (agy: FakeAgy) => Promise<AgentAnswer>,
  options?: { readonly canResume: boolean },
): FakeAgy {
  return createFakeAgy(async (method, _params, self) => {
    if (method === "reopen" && options?.canResume !== true) {
      return { kind: "refused", message: "session not found" };
    }
    if (method === "open" || method === "reopen") {
      return { kind: "result", result: ROSTER_RESULT };
    }
    if (method === "prompt") {
      return await answer(self);
    }
    return { kind: "result", result: {} };
  });
}

async function replies(agy: FakeAgy): Promise<AgentAnswer> {
  emitText(agy, "Cleared it.");
  await Promise.resolve();
  return FINISHED;
}

/**
 * Opens the conversation on what the transcript holds, sends one message, and lets its turn end. `agy` takes back the
 * conversation `map` names; with none it holds nothing.
 */
async function reopened(
  transcript: string,
  message: { readonly uuid: string; readonly words: string },
  map?: ReadonlyMap<string, AcpSessionMapping>,
): Promise<{ readonly firstPrompt: string; readonly transcript: string }> {
  const agy = createAgy(replies, { canResume: map !== undefined });
  const harness = createSessionHarness({
    argv: RESUME_ARGV,
    agy,
    existingTranscript: transcript,
    ...(map !== undefined && { initialMappings: map }),
  });
  const stdin = createLineStream();
  const running = runAcpSession(harness.deps, stdin.iterable);
  stdin.push(controlLine("init-1", { subtype: "initialize" }));
  stdin.push({ type: "user", uuid: message.uuid, message: { role: "user", content: message.words } });
  stdin.end();
  await running;
  return {
    firstPrompt: JSON.stringify(promptCalls(agy)[0]),
    transcript: [transcript, ...harness.transcriptLines].join("\n"),
  };
}

/** A turn `agy` works on, whose prompt handed the message over. */
interface HandedTurn {
  readonly agy: FakeAgy;
  readonly stdin: LineStream;
  readonly wakeup: ReturnType<typeof countedWakeup>["wakeup"];
  /** The turn each prompt went in, in the order given, as `agy` ends it. */
  readonly turns: readonly PromiseWithResolvers<AgentAnswer>[];
  /** How many times the bridge looked at `agy`'s transcript before a turn's end. */
  looks(): number;
  /** How many turns have their result. */
  results(): number;
  /** Tells the bridge to close, as its launcher does, and waits until it has. */
  closeBridge(): Promise<void>;
}

type TurnEnd = (turn: HandedTurn) => Promise<void> | void;

/** An `agy` whose every turn waits for the test to end it; a message given meanwhile goes in the same turn. */
function turnByTurn(turns: PromiseWithResolvers<AgentAnswer>[]): FakeAgy {
  let running: PromiseWithResolvers<AgentAnswer> | undefined;
  return createAgy(async () => {
    const turn = running ?? Promise.withResolvers<AgentAnswer>();
    running = turn;
    turns.push(turn);
    const answer = await turn.promise;
    running = undefined;
    return answer;
  });
}

/**
 * Opens the conversation, sends one message, which `agy` reads, and ends its turn as `end` does. `agy` was told of the
 * peer message by then unless `isTold` is false: it reads a message before it calls its model.
 */
async function unanswered(
  transcript: string,
  how: { readonly isTold?: boolean; readonly end: TurnEnd },
): Promise<{
  readonly firstPrompt: string;
  readonly transcript: string;
  readonly map: ReadonlyMap<string, AcpSessionMapping>;
}> {
  const turns: PromiseWithResolvers<AgentAnswer>[] = [];
  const agy = turnByTurn(turns);
  agy.modelCalls.isReached = how.isTold !== false;
  const { wakeup, looks } = countedWakeup();
  const harness = createSessionHarness({
    argv: RESUME_ARGV,
    agy,
    existingTranscript: transcript,
    wakeupWatch: wakeup.port,
  });
  const stdin = createLineStream();
  const shutdown = Promise.withResolvers<void>();
  const running = runAcpSession(
    { ...harness.deps, replySettleMs: REPLY_SETTLE_MS, retryWaitMs: REPLY_SETTLE_MS },
    stdin.iterable,
    { shutdown: shutdown.promise },
  );
  const closeBridge = async (): Promise<void> => {
    shutdown.resolve();
    await running;
  };
  stdin.push(controlLine("init-1", { subtype: "initialize" }));
  stdin.push({ type: "user", uuid: "u-2", message: { role: "user", content: "Continue please" } });
  await waitUntil(() => turns.length === 1, "the prompt that hands the message over");
  wakeup.emit(readStepOf(agy, 1));
  const results = (): number => harness.emitted.filter((line) => line.type === "result").length;
  await how.end({ agy, stdin, wakeup, turns, looks, results, closeBridge });
  await waitUntil(() => results() > 0, "the turn's result");
  stdin.end();
  await running;
  return {
    firstPrompt: JSON.stringify(promptCalls(agy)[0]),
    transcript: [transcript, ...harness.transcriptLines].join("\n"),
    map: harness.sessionMappings,
  };
}

export type { HandedTurn, TurnEnd };
export {
  createAgy,
  FINISHED,
  INTERRUPTED,
  PEER_WORDS,
  RESUME_ARGV,
  reopened,
  replies,
  UNANSWERED,
  unanswered,
};
