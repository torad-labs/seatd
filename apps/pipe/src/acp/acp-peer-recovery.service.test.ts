import { expect, test } from "bun:test";
import { controlLine } from "./_acp-fake.ts";
import { barrier, CANCELLED, END_TURN, say } from "./_acp-interaction-scene.ts";
import {
  createAgy,
  type HandedTurn,
  INTERRUPTED,
  PEER_WORDS,
  REPLIED,
  RESUME_ARGV,
  type ReadShown,
  reopened,
  replies,
  type TurnEnd,
  UNANSWERED,
  unanswered,
} from "./_acp-peer-recovery-scene.ts";
import { promptCalls, readStepOf } from "./_acp-steer-scene.ts";
import { LOST, startReopenScene } from "./_acp-stop-reopen-scene.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { AcpAnswer } from "./acp.types.ts";
import { parseWakeupStepsFromChunk } from "./acp-wakeup.policy.ts";

/*
 * A peer message the bridge gave `agy` and never showed, because the bridge died first, is handed to the next
 * conversation as unanswered. Once that conversation has answered it, the message is history: no conversation opened
 * later is told again that it waits for an answer, however many resumes `agy` refuses. A turn that ended without
 * `agy`'s reply answered nothing, so its message is handed over again, but not to a conversation that read it: that
 * one's next reply answers it.
 */

const REFUSED: AcpAnswer = { kind: "refused", code: -32_602, message: "Invalid params" };
/** What agy 1.6.1 records of the step a SIGTERM cut short. */
const CUT_STEP = JSON.stringify({ type: "PLANNER_RESPONSE", status: "CANCELED", thinking: "Checking it" });
/** What `agy` says, as recorded live, when it has no quota left to go on with. */
const NOTICE = "\n⚠ Individual quota reached. Resets in 114h.\n";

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

/** A killed `agy` whose transcript shows no step cut short: its answer can only be told by what it lacks, its usage. */
function killedUnrecorded(turn: HandedTurn): void {
  turn.answers.at(-1)?.resolve(END_TURN);
  turn.agy.closeIncoming();
}

/** `agy` says it cannot go on, and finishes the turn as it does after a reply. */
async function outOfQuota(turn: HandedTurn): Promise<void> {
  say(turn.agy, NOTICE);
  await barrier(turn.agy);
  turn.answers.at(-1)?.resolve(REPLIED);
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
async function finishedOnLaterMessage(turn: HandedTurn): Promise<void> {
  await joined(turn);
  turn.answers.at(-1)?.resolve(REPLIED);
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

const UNANSWERED_TURNS: readonly {
  readonly what: string;
  readonly read: ReadShown;
  readonly end: TurnEnd;
}[] = [
  { what: "agy was killed", read: "before the answer", end: killed },
  { what: "agy was killed", read: "after the answer", end: killed },
  { what: "agy was killed", read: "never", end: killed },
  { what: "agy was killed on a later message", read: "before the answer", end: killedOnLaterMessage },
  { what: "agy was killed on a later message", read: "after the answer", end: killedOnLaterMessage },
  { what: "agy was killed with no step cut short", read: "before the answer", end: killedUnrecorded },
  { what: "agy was killed as the bridge closed", read: "before the answer", end: killedAsBridgeCloses },
  { what: "agy was killed as the bridge closed", read: "never", end: killedAsBridgeCloses },
  { what: "agy finished on a later message", read: "never", end: finishedOnLaterMessage },
  { what: "agy ran out of quota", read: "before the answer", end: outOfQuota },
  { what: "the turn was stopped", read: "before the answer", end: stopped },
  { what: "the turn was stopped", read: "after the answer", end: stopped },
  { what: "the turn was stopped", read: "never", end: stopped },
  { what: "agy refused the prompt", read: "never", end: refused },
];

for (const { what, read, end } of UNANSWERED_TURNS) {
  test(`a peer message waits for its answer after ${what} (read shown ${read})`, async () => {
    const first = await unanswered(INTERRUPTED, { read, end });
    const next = await reopened(first.transcript, { uuid: "u-4", words: "And the tests?" });
    const later = await reopened(next.transcript, { uuid: "u-5", words: "And the docs?" });
    const takenBack = await reopened(first.transcript, { uuid: "u-4", words: "And the tests?" }, first.map);
    const afterTakenBack = await reopened(takenBack.transcript, { uuid: "u-5", words: "And the docs?" });

    expect(first.firstPrompt).toContain(UNANSWERED);
    expect(next.firstPrompt).toContain(UNANSWERED);
    expect(next.firstPrompt.split(PEER_WORDS)).toHaveLength(2);
    expect(later.firstPrompt).not.toContain(UNANSWERED);
    // A conversation that read the message holds it, and goes on from there when `agy` takes it back.
    expect(takenBack.firstPrompt.includes(PEER_WORDS)).toBe(read === "never");
    expect(afterTakenBack.firstPrompt).not.toContain(UNANSWERED);
  });
}

test("a peer message agy answered is not handed over again when the bridge closes on that answer", async () => {
  const first = await unanswered(INTERRUPTED, {
    read: "before the answer",
    end: (turn: HandedTurn): Promise<void> => closedOn(turn, REPLIED),
  });
  const next = await reopened(first.transcript, { uuid: "u-4", words: "And the tests?" });

  expect(first.firstPrompt).toContain(UNANSWERED);
  expect(next.firstPrompt).not.toContain(UNANSWERED);
});

/** The person sends another message once every turn before it has its result, and `end` ends its turn. */
async function nextTurn(turn: HandedTurn, uuid: string, end: TurnEnd): Promise<void> {
  const given = turn.answers.length;
  await waitUntil(() => turn.results() === given, "the result of the turn before");
  turn.stdin.push({ type: "user", uuid, message: { role: "user", content: `Message ${uuid}` } });
  await waitUntil(() => turn.answers.length > given, "the next message given");
  await end(turn);
}

function replied(turn: HandedTurn): void {
  turn.answers.at(-1)?.resolve(REPLIED);
}

async function repliedAfterNotice(turn: HandedTurn): Promise<void> {
  say(turn.agy, NOTICE);
  say(turn.agy, "Cleared it.");
  await barrier(turn.agy);
  replied(turn);
}

/** Work `agy` left in the background holds the prompt open: only its transcript shows that it replied. */
async function repliedAheadOfItsAnswer(turn: HandedTurn, streamed = "Cleared it."): Promise<void> {
  const before = turn.results();
  say(turn.agy, streamed);
  await barrier(turn.agy);
  turn.wakeup.emit(readStepOf(turn.agy, turn.answers.length));
  const reply = { thinking: "", content: "Cleared it.", toolCalls: [], usage: undefined };
  turn.wakeup.emit({ kind: "planner", ...reply });
  await waitUntil(() => turn.results() > before, "the turn's end at the reply");
  turn.answers.at(-1)?.resolve(END_TURN);
}

for (const { what, first, later, isWaiting } of [
  { what: "a Stop, then a turn out of quota", first: stopped, later: outOfQuota, isWaiting: true },
  {
    what: "a Stop, then a kill with no step cut short",
    first: stopped,
    later: killedUnrecorded,
    isWaiting: true,
  },
  { what: "a turn out of quota, then a reply", first: outOfQuota, later: replied, isWaiting: false },
  {
    what: "a Stop, then a reply after a notice",
    first: stopped,
    later: repliedAfterNotice,
    isWaiting: false,
  },
  {
    what: "a Stop, then a reply ahead of agy's answer",
    first: stopped,
    later: repliedAheadOfItsAnswer,
    isWaiting: false,
  },
  {
    what: "a Stop, then a reply agy streamed nothing of after a notice",
    first: stopped,
    later: (turn: HandedTurn): Promise<void> => repliedAheadOfItsAnswer(turn, NOTICE),
    isWaiting: false,
  },
]) {
  test(`a peer message agy read is answered by its reply alone: ${what}`, async () => {
    const handed = await unanswered(INTERRUPTED, {
      read: "before the answer",
      end: async (turn: HandedTurn): Promise<void> => {
        await first(turn);
        await nextTurn(turn, "u-3", later);
      },
    });
    const next = await reopened(handed.transcript, { uuid: "u-4", words: "And the tests?" });

    expect(handed.firstPrompt).toContain(UNANSWERED);
    expect(next.firstPrompt.includes(UNANSWERED)).toBe(isWaiting);
  });
}

async function stoppedTwiceThenRepliedTwice(turn: HandedTurn): Promise<void> {
  await stopped(turn);
  await nextTurn(turn, "u-3", stopped);
  await nextTurn(turn, "u-4", replied);
  await nextTurn(turn, "u-5", replied);
}

test("a peer message agy read is answered once, by its first reply in that conversation", async () => {
  const first = await unanswered(INTERRUPTED, {
    read: "before the answer",
    end: stoppedTwiceThenRepliedTwice,
  });
  const next = await reopened(first.transcript, { uuid: "u-6", words: "And the tests?" });

  expect(first.firstPrompt).toContain(UNANSWERED);
  expect(next.firstPrompt).not.toContain(UNANSWERED);
  const marks = first.transcript.split("\n").filter((line) => line.includes("absorbed_mid_turn"));
  expect(marks.map((line) => line.includes('"answered":true'))).toEqual([false, true]);
});

test("a peer message handed only to the agy opened in place of a lost one is answered by its reply", async () => {
  const first = await unanswered(INTERRUPTED, { read: "before the answer", end: stopped });
  // The conversation that read it is taken back, and lost before it says anything: the next `agy` refuses it.
  const lost = createAgy(() => Promise.resolve(LOST), { canResume: true });
  const replacement = createAgy(replies);
  const session = startReopenScene([lost, replacement], {
    first: controlLine("init-1", { subtype: "initialize" }),
    argv: RESUME_ARGV,
    existingTranscript: first.transcript,
    initialMappings: first.map,
  });
  session.stdin.push({ type: "user", uuid: "u-4", message: { role: "user", content: "And the tests?" } });
  session.stdin.end();
  await session.running;
  const transcript = [first.transcript, ...session.harness.transcriptLines].join("\n");
  const next = await reopened(transcript, { uuid: "u-5", words: "And the docs?" });

  expect(JSON.stringify(promptCalls(lost))).not.toContain(PEER_WORDS);
  expect(JSON.stringify(promptCalls(replacement))).toContain(UNANSWERED);
  expect(next.firstPrompt).not.toContain(UNANSWERED);
});
