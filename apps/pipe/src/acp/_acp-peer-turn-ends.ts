import { controlLine } from "./_acp-fake.ts";
import { barrier, CANCELLED, callTool, END_TURN, say } from "./_acp-interaction-scene.ts";
import { type HandedTurn, REPLIED } from "./_acp-peer-recovery-scene.ts";
import { readStepOf } from "./_acp-steer-scene.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { AcpAnswer } from "./acp.types.ts";
import { parseWakeupStepsFromChunk } from "./acp-wakeup.policy.ts";

/* The ways a turn whose prompt handed a peer message over can end (`acp-peer-recovery.service.test.ts`). */

const REFUSED: AcpAnswer = { kind: "refused", code: -32_602, message: "Invalid params" };
const FAILED: AcpAnswer = { kind: "refused", code: -32_603, message: "Internal error" };
/** What agy 1.6.1 records of the step a SIGTERM cut short. */
const CUT_STEP = JSON.stringify({ type: "PLANNER_RESPONSE", status: "CANCELED", thinking: "Checking it" });
/** What `agy` says, as recorded live, when it has no quota left to go on with. */
const NOTICE = "\n⚠ Individual quota reached. Resets in 114h.\n";

/** `agy` has recorded that it read the prompt, and the bridge sees it only when it looks next. */
function recordLateRead(turn: HandedTurn): void {
  if (turn.read === "after the answer") {
    turn.wakeup.write(readStepOf(turn.agy, 1));
  }
}

/**
 * As recorded live, agy 1.6.1 answers a SIGTERM with a bare end_turn, records the step it was in as cancelled and
 * closes stdout.
 */
async function killed(turn: HandedTurn): Promise<void> {
  const before = turn.looks();
  turn.answers.at(-1)?.resolve(END_TURN);
  await waitUntil(() => turn.looks() > before, "the turn's last look");
  recordLateRead(turn);
  for (const step of parseWakeupStepsFromChunk(CUT_STEP)) {
    turn.wakeup.write(step);
  }
  turn.agy.closeIncoming();
}

/** Killed in the middle of its words with no step cut short on record: only the usage its answer lacks tells. */
async function killedUnrecorded(turn: HandedTurn): Promise<void> {
  say(turn.agy, "Let me");
  await barrier(turn.agy);
  turn.answers.at(-1)?.resolve(END_TURN);
  turn.agy.closeIncoming();
}

/** `agy` says all this, and finishes the turn as it does after a reply. */
async function finished(turn: HandedTurn, ...said: readonly string[]): Promise<void> {
  for (const text of said) {
    say(turn.agy, text);
  }
  await barrier(turn.agy);
  turn.answers.at(-1)?.resolve(REPLIED);
}

function replied(turn: HandedTurn): Promise<void> {
  return finished(turn, "Cleared it.");
}

/** The person stops the turn in the middle of `agy`'s words. */
async function stoppedMidWords(turn: HandedTurn): Promise<void> {
  say(turn.agy, "Let me");
  await barrier(turn.agy);
  await stopped(turn);
}

/** `agy` cannot go on in the middle of its words, and says so. */
function outOfQuota(turn: HandedTurn): Promise<void> {
  return finished(turn, "Let me", NOTICE, "\n");
}

interface ShownStep {
  readonly content: string;
  readonly isDiscarded?: true;
}

/** `agy`'s transcript shows a step it took, once the bridge has taken in all it sent before. */
async function showStep(turn: HandedTurn, step: ShownStep): Promise<void> {
  await barrier(turn.agy);
  turn.wakeup.emit({ kind: "planner", thinking: "Checking it", toolCalls: [], usage: undefined, ...step });
}

/** Only `agy`'s transcript shows the step that ends the turn, as its prompt is still open. */
async function endedAhead(turn: HandedTurn, step: ShownStep): Promise<void> {
  const before = turn.results();
  await showStep(turn, step);
  await waitUntil(() => turn.results() > before, "the turn's end at the step");
  turn.answers.at(-1)?.resolve(END_TURN);
}

/** The bridge reads ACP and `agy`'s transcript apart, so a reply's last piece, blank here, can come after its step. */
async function repliedWithLateBlank(turn: HandedTurn): Promise<void> {
  say(turn.agy, "Cleared it.");
  await showStep(turn, { content: "Cleared it.\n" });
  await finished(turn, "\n");
}

/** As recorded live, `agy` ends a step on a thought alone while it waits for a command it left in the background. */
async function waitedOnItsWork(turn: HandedTurn): Promise<void> {
  say(turn.agy, "I will clear it.");
  callTool(turn.agy, "clear");
  await endedAhead(turn, { content: "" });
}

/** `agy` throws its first words away, and has said its reply by the time its transcript shows that. */
async function repliedOnSecondTry(turn: HandedTurn): Promise<void> {
  say(turn.agy, "Let me");
  say(turn.agy, "Cleared it.");
  await showStep(turn, { content: "Let me", isDiscarded: true });
  await finished(turn);
}

/** `agy` throws the reply it gave away and never tries again. */
async function gaveUp(turn: HandedTurn): Promise<void> {
  say(turn.agy, "Cleared it.");
  await endedAhead(turn, { content: "Cleared it.", isDiscarded: true });
}

/** `agy` answers, and the bridge closes before it has looked at what `agy` recorded last. */
async function closedOn(turn: HandedTurn, answer: AcpAnswer): Promise<void> {
  const release = turn.wakeup.holdLooks();
  const before = turn.looks();
  turn.answers[0]?.resolve(answer);
  await waitUntil(() => turn.looks() > before, "the turn's last look");
  await turn.closeBridge();
  release();
}

/** A message sent into the turn, which `agy` reads and goes on with. */
async function joined(turn: HandedTurn): Promise<void> {
  turn.stdin.push({ type: "user", uuid: "u-3", message: { role: "user", content: "And check lint" } });
  await waitUntil(() => turn.answers.length === 2, "the message sent into the turn");
  turn.wakeup.emit(readStepOf(turn.agy, 2));
}

/** The bridge sees the answer a killed `agy` gives, and closes before it can see that it was killed. */
function killedAsBridgeCloses(turn: HandedTurn): Promise<void> {
  return closedOn(turn, END_TURN);
}

async function killedOnLaterMessage(turn: HandedTurn): Promise<void> {
  await joined(turn);
  await killed(turn);
}

/** Only the later message is known to be answered: nothing shows `agy` read the prompt before it. */
async function repliedOnLaterMessage(turn: HandedTurn): Promise<void> {
  await joined(turn);
  await replied(turn);
}

/** The answer to the prompt before the later message only passes the turn on to it, so the turn has no reply. */
async function failedOnLaterMessage(turn: HandedTurn): Promise<void> {
  say(turn.agy, "Let me");
  await barrier(turn.agy);
  await joined(turn);
  turn.answers.at(-1)?.resolve(FAILED);
}

async function stopped(turn: HandedTurn): Promise<void> {
  const cancels = (): number => turn.agy.calls.filter((call) => call.method === "session/cancel").length;
  const before = cancels();
  turn.stdin.push(controlLine(`stop-${before}`, { subtype: "interrupt" }));
  await waitUntil(() => cancels() > before, "the Stop");
  recordLateRead(turn);
  turn.answers.at(-1)?.resolve(CANCELLED);
}

function refused(turn: HandedTurn): void {
  turn.answers[0]?.resolve(REFUSED);
}

/** `agy` replies while work it left in the background holds the prompt open, having streamed this of its reply. */
function repliedAhead(turn: HandedTurn, streamed: string): Promise<void> {
  say(turn.agy, streamed);
  return endedAhead(turn, { content: "Cleared it." });
}

export {
  closedOn,
  failedOnLaterMessage,
  finished,
  gaveUp,
  killed,
  killedAsBridgeCloses,
  killedOnLaterMessage,
  killedUnrecorded,
  NOTICE,
  outOfQuota,
  refused,
  replied,
  repliedAhead,
  repliedOnLaterMessage,
  repliedOnSecondTry,
  repliedWithLateBlank,
  stopped,
  stoppedMidWords,
  waitedOnItsWork,
};
