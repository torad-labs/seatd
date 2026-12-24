import { controlLine } from "./_acp-fake.ts";
import { barrier, CANCELLED, callTool, say } from "./_acp-interaction-scene.ts";
import { FINISHED, type HandedTurn } from "./_acp-peer-recovery-scene.ts";
import { readStepOf } from "./_acp-steer-scene.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { AgentAnswer } from "./acp.types.ts";

/* The ways a turn whose prompt handed a peer message over can end (`acp-peer-recovery.service.test.ts`). */

const REFUSED: AgentAnswer = { kind: "refused", message: "Invalid params" };
const FAILED: AgentAnswer = { kind: "refused", message: "Internal error" };
/** What `agy` says, as recorded live, when it has no quota left to go on with. */
const NO_QUOTA: AgentAnswer = { kind: "refused", message: "Individual quota reached. Resets in 114h." };
const LOST: AgentAnswer = { kind: "ended" };

/** Killed in the middle of its words: a turn it said nothing of would be given again. */
async function killed(turn: HandedTurn): Promise<void> {
  say(turn.agy, "Checking it.");
  await barrier(turn.agy);
  turn.turns.at(-1)?.resolve(LOST);
  turn.agy.closeIncoming();
}

/** `agy` says all this, and finishes the turn as it does after a reply. */
async function finished(turn: HandedTurn, ...said: readonly string[]): Promise<void> {
  for (const text of said) {
    say(turn.agy, text);
  }
  await barrier(turn.agy);
  turn.turns.at(-1)?.resolve(FINISHED);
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
async function outOfQuota(turn: HandedTurn): Promise<void> {
  say(turn.agy, "Let me");
  await barrier(turn.agy);
  turn.turns.at(-1)?.resolve(NO_QUOTA);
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

/** Only `agy`'s transcript shows the step that ends the turn, as background work still holds it open. */
async function endedAhead(turn: HandedTurn, step: ShownStep): Promise<void> {
  const before = turn.results();
  await showStep(turn, step);
  await waitUntil(() => turn.results() > before, "the turn's end at the step");
  turn.turns.at(-1)?.resolve(FINISHED);
}

/** `agy`'s output and its transcript are read apart, so a reply's last piece, blank here, can come after its step. */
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

/** The turn ends so, and the bridge closes before it has looked at what `agy` recorded last. */
async function closedOn(turn: HandedTurn, answer: AgentAnswer): Promise<void> {
  const release = turn.wakeup.holdLooks();
  const before = turn.looks();
  turn.turns[0]?.resolve(answer);
  await waitUntil(() => turn.looks() > before, "the turn's last look");
  await turn.closeBridge();
  release();
}

/** A message sent into the turn, which `agy` reads and goes on with. */
async function joined(turn: HandedTurn): Promise<void> {
  turn.stdin.push({ type: "user", uuid: "u-3", message: { role: "user", content: "And check lint" } });
  await waitUntil(() => turn.turns.length === 2, "the message sent into the turn");
  turn.wakeup.emit(readStepOf(turn.agy, 2));
}

async function killedAsBridgeCloses(turn: HandedTurn): Promise<void> {
  say(turn.agy, "Checking it.");
  await barrier(turn.agy);
  await closedOn(turn, LOST);
}

async function killedOnLaterMessage(turn: HandedTurn): Promise<void> {
  await joined(turn);
  await killed(turn);
}

async function repliedOnLaterMessage(turn: HandedTurn): Promise<void> {
  await joined(turn);
  await replied(turn);
}

async function failedOnLaterMessage(turn: HandedTurn): Promise<void> {
  say(turn.agy, "Let me");
  await barrier(turn.agy);
  await joined(turn);
  turn.turns.at(-1)?.resolve(FAILED);
}

async function stopped(turn: HandedTurn): Promise<void> {
  const stops = (): number => turn.agy.calls.filter((call) => call.method === "stop").length;
  const before = stops();
  turn.stdin.push(controlLine(`stop-${before}`, { subtype: "interrupt" }));
  await waitUntil(() => stops() > before, "the Stop");
  turn.turns.at(-1)?.resolve(CANCELLED);
}

function refused(turn: HandedTurn): void {
  turn.turns[0]?.resolve(REFUSED);
}

/** `agy` replies while work it left in the background holds the turn open, having streamed this of its reply. */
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
