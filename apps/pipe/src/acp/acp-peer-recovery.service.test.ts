import { expect, test } from "bun:test";
import {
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
import { CANCELLED, END_TURN } from "./_acp-interaction-scene.ts";
import { promptCalls, readStepOf } from "./_acp-steer-scene.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { AcpAnswer, AcpSessionMapping } from "./acp.types.ts";
import { runAcpSession } from "./acp-session.service.ts";
import { parseWakeupStepsFromChunk } from "./acp-wakeup.policy.ts";

/*
 * A peer message the bridge gave `agy` and never showed, because the bridge died first, is handed to the next
 * conversation as unanswered. Once that conversation has answered it, the message is history: no conversation opened
 * later is told again that it waits for an answer, however many resumes `agy` refuses. A turn that ended without
 * `agy`'s reply answered nothing, so its message is handed over again, but not to a conversation that read it.
 */

const RESUME_ARGV: readonly string[] = ["--resume=claude-sess-99", "--model=claude-antigravity--gem-4-neon"];
const NOT_FOUND_CODE = -32_004;
const REPLIED: AcpAnswer = {
  kind: "result",
  result: { stopReason: "end_turn", usage: { inputTokens: 10, outputTokens: 2 } },
};
const REFUSED: AcpAnswer = { kind: "refused", code: -32_602, message: "Invalid params" };
/** What agy 1.6.1 records of the step a SIGTERM cut short. */
const CUT_STEP = JSON.stringify({ type: "PLANNER_RESPONSE", status: "CANCELED", thinking: "Checking it" });
/** Longer than a test may run: a killed turn ends because its `agy` is gone, not because this ran out. */
const UNREACHED_SETTLE_MS = 60_000;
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
  options?: { readonly canResume: boolean },
): FakeAgy {
  return createFakeAgy(async (method, _params, self) => {
    if (method === "session/resume" && options?.canResume !== true) {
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

test("a peer message a conversation was handed and answered is history to the next one, never unanswered again", async () => {
  const first = await reopened(INTERRUPTED, { uuid: "u-2", words: "Continue please" });
  const second = await reopened(first.transcript, { uuid: "u-3", words: "And the tests?" });

  expect(first.firstPrompt).toContain(UNANSWERED);
  expect(first.firstPrompt).toContain(PEER_WORDS);
  expect(second.firstPrompt).not.toContain(UNANSWERED);
  // Its words are told once, in their place: after the turn it arrived in, before the turn that answered it.
  expect(second.firstPrompt.split(PEER_WORDS)).toHaveLength(2);
  expect(second.firstPrompt.indexOf(PEER_WORDS)).toBeGreaterThan(
    second.firstPrompt.indexOf("We are debugging."),
  );
  expect(second.firstPrompt.indexOf(PEER_WORDS)).toBeLessThan(second.firstPrompt.indexOf("Continue please"));
});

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
    // A message sent into the turn takes it over from the prompt before.
    answers.at(-1)?.resolve(END_TURN);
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
  const running = runAcpSession({ ...harness.deps, canSteerTurns: true }, stdin.iterable);
  stdin.push(controlLine("init-1", { subtype: "initialize" }));
  stdin.push({ type: "user", uuid: "u-2", message: { role: "user", content: "Continue please" } });
  await waitUntil(() => answers.length === 1, "the prompt that hands the message over");
  if (how.read === "before the answer") {
    wakeup.emit(readStepOf(agy, 1));
  }
  await how.end({ read: how.read, agy, stdin, wakeup, answers, looks });
  await waitUntil(() => harness.emitted.some((line) => line.type === "result"), "the turn's result");
  stdin.end();
  await running;
  return {
    firstPrompt: JSON.stringify(promptCalls(agy)[0]),
    transcript: [transcript, ...harness.transcriptLines].join("\n"),
    map: harness.sessionMappings,
  };
}

/**
 * As recorded live, agy 1.6.1 answers a SIGTERM with a bare end_turn, records the step it was in as cancelled and
 * closes stdout.
 */
async function killed(turn: HandedTurn): Promise<void> {
  const before = turn.looks();
  turn.answers.at(-1)?.resolve(END_TURN);
  await waitUntil(() => turn.looks() > before, "the turn's last look");
  if (turn.read === "after the answer") {
    turn.wakeup.write(readStepOf(turn.agy, 1));
  }
  for (const step of parseWakeupStepsFromChunk(CUT_STEP)) {
    turn.wakeup.write(step);
  }
  turn.agy.closeIncoming();
}

/** A message sent into the turn, which `agy` reads and goes on with. */
async function joined(turn: HandedTurn): Promise<void> {
  turn.stdin.push({ type: "user", uuid: "u-3", message: { role: "user", content: "And check lint" } });
  await waitUntil(() => turn.answers.length === 2, "the message sent into the turn");
  turn.wakeup.emit(readStepOf(turn.agy, 2));
}

async function killedOnLaterMessage(turn: HandedTurn): Promise<void> {
  await joined(turn);
  await killed(turn);
}

/** Only the later message is known to be answered: nothing shows `agy` read the prompt before it. */
async function finishedOnLaterMessage(turn: HandedTurn): Promise<void> {
  await joined(turn);
  turn.answers.at(-1)?.resolve(REPLIED);
}

async function stopped(turn: HandedTurn): Promise<void> {
  turn.stdin.push(controlLine("stop-1", { subtype: "interrupt" }));
  await waitUntil(() => turn.agy.calls.some((call) => call.method === "session/cancel"), "the Stop");
  turn.answers[0]?.resolve(CANCELLED);
}

function refused(turn: HandedTurn): void {
  turn.answers[0]?.resolve(REFUSED);
}

const UNANSWERED_TURNS: readonly {
  readonly what: string;
  readonly read: ReadShown;
  readonly end: TurnEnd;
}[] = [
  { what: "agy was killed", read: "before the answer", end: killed },
  { what: "agy was killed", read: "after the answer", end: killed },
  { what: "agy was killed", read: "never", end: killed },
  { what: "agy was killed on a later message", read: "before the answer", end: killedOnLaterMessage },
  { what: "agy finished on a later message", read: "never", end: finishedOnLaterMessage },
  { what: "the turn was stopped", read: "before the answer", end: stopped },
  { what: "the turn was stopped", read: "never", end: stopped },
  { what: "agy refused the prompt", read: "never", end: refused },
];

for (const { what, read, end } of UNANSWERED_TURNS) {
  test(`a peer message waits for its answer after ${what} (read shown ${read})`, async () => {
    const first = await unanswered(INTERRUPTED, { read, end });
    const next = await reopened(first.transcript, { uuid: "u-4", words: "And the tests?" });
    const later = await reopened(next.transcript, { uuid: "u-5", words: "And the docs?" });
    const takenBack = await reopened(first.transcript, { uuid: "u-4", words: "And the tests?" }, first.map);

    expect(first.firstPrompt).toContain(UNANSWERED);
    expect(next.firstPrompt).toContain(UNANSWERED);
    expect(next.firstPrompt.split(PEER_WORDS)).toHaveLength(2);
    expect(later.firstPrompt).not.toContain(UNANSWERED);
    // A conversation that read the message holds it, and goes on from there when `agy` takes it back.
    expect(takenBack.firstPrompt.includes(PEER_WORDS)).toBe(read === "never");
  });
}
