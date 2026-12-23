import {
  AGY_HELLO,
  controlLine,
  createFakeAgy,
  createLineStream,
  createSessionHarness,
  type FakeAgy,
  type LineStream,
  ROSTER_RESULT,
  updateEnvelope,
} from "./_acp-fake.ts";
import { countedWakeup } from "./_acp-interaction-edges.ts";
import { promptCalls, readStepOf } from "./_acp-steer-scene.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { AcpAnswer, AcpSessionMapping, JsonRecord } from "./acp.types.ts";
import { runAcpSession } from "./acp-session.service.ts";

/*
 * The scene of the peer recovery tests: a Claude conversation whose bridge died after it gave `agy` a peer message and
 * before it showed it, opened again on the real session, so that the turn that opens it is handed the message.
 */

const RESUME_ARGV: readonly string[] = ["--resume=claude-sess-99", "--model=claude-antigravity--gem-4-neon"];
const NOT_FOUND_CODE = -32_004;
const REPLIED: AcpAnswer = {
  kind: "result",
  result: { stopReason: "end_turn", usage: { inputTokens: 10, outputTokens: 2 } },
};
/** Longer than a test may run: a killed turn ends because its `agy` is gone, not because this ran out. */
const UNREACHED_SETTLE_MS = 60_000;
/** How long a reply waits for `agy` to answer the prompt before it ends the turn itself, or for another try at it. */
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
  answer: (agy: FakeAgy) => Promise<AcpAnswer>,
  options: { readonly canResume?: boolean; readonly hello?: JsonRecord } = {},
): FakeAgy {
  return createFakeAgy(async (method, _params, self) => {
    if (method === "initialize") {
      return { kind: "result", result: options.hello ?? AGY_HELLO };
    }
    if (method === "session/resume" && options.canResume !== true) {
      return { kind: "refused", code: NOT_FOUND_CODE, message: "session not found" };
    }
    if (method === "session/new" || method === "session/resume") {
      return { kind: "result", result: ROSTER_RESULT };
    }
    if (method === "session/prompt") {
      return await answer(self);
    }
    return { kind: "result", result: {} };
  });
}

async function replies(agy: FakeAgy): Promise<AcpAnswer> {
  agy.emit(
    updateEnvelope({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Cleared it." } }),
  );
  await Promise.resolve();
  return REPLIED;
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

/** When `agy`'s transcript shows it read the prompt that handed the message over. */
type ReadShown = "before the answer" | "after the answer" | "never";

/** A turn `agy` works on, whose prompt handed the message over. */
interface HandedTurn {
  readonly read: ReadShown;
  readonly agy: FakeAgy;
  readonly stdin: LineStream;
  readonly wakeup: ReturnType<typeof countedWakeup>["wakeup"];
  /** The answer each prompt of the turn waits on, in the order given. */
  readonly answers: readonly PromiseWithResolvers<AcpAnswer>[];
  /** How many times the bridge looked at `agy`'s transcript before a turn's end. */
  looks(): number;
  /** How many turns have their result. */
  results(): number;
  /** Tells the bridge to close, as its launcher does, and waits until it has. */
  closeBridge(): Promise<void>;
}

type TurnEnd = (turn: HandedTurn) => Promise<void> | void;

/** Opens the conversation, sends one message, and ends its turn as `end` does. */
async function unanswered(
  transcript: string,
  how: { readonly read: ReadShown; readonly end: TurnEnd },
): Promise<{
  readonly firstPrompt: string;
  readonly transcript: string;
  readonly map: ReadonlyMap<string, AcpSessionMapping>;
}> {
  const answers: PromiseWithResolvers<AcpAnswer>[] = [];
  const agy = createAgy(async () => {
    // A message sent into the turn takes it over from the prompt before, whose answer names its usage (agy 1.6.2).
    answers.at(-1)?.resolve(REPLIED);
    const answer = Promise.withResolvers<AcpAnswer>();
    answers.push(answer);
    return await answer.promise;
  });
  const { wakeup, looks } = countedWakeup();
  const harness = createSessionHarness({
    argv: RESUME_ARGV,
    agy,
    existingTranscript: transcript,
    wakeupWatch: wakeup.port,
    readSettleMs: UNREACHED_SETTLE_MS,
  });
  const stdin = createLineStream();
  const shutdown = Promise.withResolvers<void>();
  const running = runAcpSession(
    { ...harness.deps, canSteerTurns: true, replySettleMs: REPLY_SETTLE_MS, retryWaitMs: REPLY_SETTLE_MS },
    stdin.iterable,
    { shutdown: shutdown.promise },
  );
  const closeBridge = async (): Promise<void> => {
    shutdown.resolve();
    await running;
  };
  stdin.push(controlLine("init-1", { subtype: "initialize" }));
  stdin.push({ type: "user", uuid: "u-2", message: { role: "user", content: "Continue please" } });
  await waitUntil(() => answers.length === 1, "the prompt that hands the message over");
  if (how.read === "before the answer") {
    wakeup.emit(readStepOf(agy, 1));
  }
  const results = (): number => harness.emitted.filter((line) => line.type === "result").length;
  await how.end({ read: how.read, agy, stdin, wakeup, answers, looks, results, closeBridge });
  await waitUntil(() => results() > 0, "the turn's result");
  stdin.end();
  await running;
  return {
    firstPrompt: JSON.stringify(promptCalls(agy)[0]),
    transcript: [transcript, ...harness.transcriptLines].join("\n"),
    map: harness.sessionMappings,
  };
}

export type { HandedTurn, ReadShown, TurnEnd };
export {
  createAgy,
  INTERRUPTED,
  PEER_WORDS,
  REPLIED,
  RESUME_ARGV,
  reopened,
  replies,
  UNANSWERED,
  unanswered,
};
