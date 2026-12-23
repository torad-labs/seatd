import { expect, test } from "bun:test";
import { controlLine } from "./_acp-fake.ts";
import { barrier, END_TURN, say } from "./_acp-interaction-scene.ts";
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
import {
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
} from "./_acp-peer-turn-ends.ts";
import { promptCalls, readStepOf } from "./_acp-steer-scene.ts";
import { LOST, resultsOf, startReopenScene } from "./_acp-stop-reopen-scene.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { AcpAnswer } from "./acp.types.ts";

/*
 * A peer message the bridge gave `agy` and never showed, because the bridge died first, is handed to the next
 * conversation as unanswered. Once that conversation has answered it, the message is history: no conversation opened
 * later is told again that it waits for an answer, however many resumes `agy` refuses. A turn that ended without
 * `agy`'s reply answered nothing, so its message is handed over again, but not to a conversation that read it: that
 * one's next reply answers it.
 */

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
  { what: "agy was killed with no step cut short", read: "never", end: killedUnrecorded },
  { what: "agy was killed as the bridge closed", read: "before the answer", end: killedAsBridgeCloses },
  { what: "agy was killed as the bridge closed", read: "never", end: killedAsBridgeCloses },
  { what: "agy replied to a later message", read: "never", end: repliedOnLaterMessage },
  { what: "agy failed a later message", read: "before the answer", end: failedOnLaterMessage },
  { what: "agy ran out of quota", read: "before the answer", end: outOfQuota },
  { what: "agy finished without a word", read: "before the answer", end: finished },
  {
    what: "agy finished on a blank line",
    read: "before the answer",
    end: (turn: HandedTurn): Promise<void> => finished(turn, "\n"),
  },
  { what: "agy waited on its background work", read: "before the answer", end: waitedOnItsWork },
  { what: "agy threw its reply away", read: "before the answer", end: gaveUp },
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
    end: async (turn: HandedTurn): Promise<void> => {
      say(turn.agy, "Cleared it.");
      await barrier(turn.agy);
      await closedOn(turn, REPLIED);
    },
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
  turn.wakeup.emit(readStepOf(turn.agy, turn.answers.length));
  await end(turn);
}

for (const { what, first, later, isWaiting } of [
  { what: "a Stop, then a turn out of quota", first: stopped, later: outOfQuota, isWaiting: true },
  {
    what: "a Stop, then a kill with no step cut short",
    first: stopped,
    later: killedUnrecorded,
    isWaiting: true,
  },
  {
    what: "a Stop, then a wait for background work",
    first: stopped,
    later: waitedOnItsWork,
    isWaiting: true,
  },
  {
    what: "a Stop in the middle of its words, then silence",
    first: stoppedMidWords,
    later: finished,
    isWaiting: true,
  },
  { what: "a turn out of quota, then a reply", first: outOfQuota, later: replied, isWaiting: false },
  {
    what: "a Stop, then a reply that ends on a late blank",
    first: stopped,
    later: repliedWithLateBlank,
    isWaiting: false,
  },
  {
    what: "a Stop, then a reply on a second try",
    first: stopped,
    later: repliedOnSecondTry,
    isWaiting: false,
  },
  {
    what: "a Stop, then a reply after a notice",
    first: stopped,
    later: (turn: HandedTurn): Promise<void> => finished(turn, NOTICE, "Cleared it."),
    isWaiting: false,
  },
  {
    what: "a Stop, then a reply ahead of agy's answer",
    first: stopped,
    later: (turn: HandedTurn): Promise<void> => repliedAhead(turn, "Cleared it."),
    isWaiting: false,
  },
  {
    what: "a Stop, then a reply agy streamed nothing of after a notice",
    first: stopped,
    later: (turn: HandedTurn): Promise<void> => repliedAhead(turn, NOTICE),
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

test("a peer message is answered by the reply of an agent that never says it names usage, and names none", async () => {
  const other = createAgy(
    async (agy): Promise<AcpAnswer> => {
      await replies(agy);
      return END_TURN;
    },
    { hello: {} },
  );
  const session = startReopenScene([other], {
    first: controlLine("init-1", { subtype: "initialize" }),
    argv: RESUME_ARGV,
    existingTranscript: INTERRUPTED,
  });
  session.stdin.push({ type: "user", uuid: "u-2", message: { role: "user", content: "Continue please" } });
  await waitUntil(() => resultsOf(session.harness.emitted).length > 0, "the turn's result");
  session.stdin.end();
  await session.running;
  const transcript = [INTERRUPTED, ...session.harness.transcriptLines].join("\n");
  const next = await reopened(transcript, { uuid: "u-3", words: "And the tests?" });

  expect(JSON.stringify(promptCalls(other))).toContain(UNANSWERED);
  expect(next.firstPrompt).not.toContain(UNANSWERED);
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
