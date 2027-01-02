import { expect, test } from "bun:test";
import { controlLine } from "./_acp-fake.ts";
import { barrier, say } from "./_acp-interaction-scene.ts";
import {
  createAgy,
  FINISHED,
  type HandedTurn,
  INTERRUPTED,
  PEER_WORDS,
  RESUME_ARGV,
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
import { LOST, startReopenScene } from "./_acp-stop-reopen-scene.ts";
import { waitUntil } from "./_acp-wait.ts";

/*
 * A peer message the bridge gave `agy` and never showed, because the bridge died first, is handed to the next
 * conversation as unanswered. Once that conversation has answered it, the message is history: no conversation opened
 * later is told again that it waits for an answer, however many resumes `agy` refuses. A turn that ended without
 * `agy`'s reply answered nothing, so its message is handed over again, but not to a conversation that was told of it:
 * that one's next reply answers it. `agy` is told as it calls its model, after it read the message of the turn.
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
  readonly isTold?: boolean;
  readonly end: TurnEnd;
}[] = [
  { what: "agy was killed", end: killed },
  { what: "agy was killed before it was told", isTold: false, end: killed },
  { what: "agy was killed on a later message", end: killedOnLaterMessage },
  { what: "agy was killed as the bridge closed", end: killedAsBridgeCloses },
  {
    what: "agy was killed before it was told, as the bridge closed",
    isTold: false,
    end: killedAsBridgeCloses,
  },
  { what: "agy failed a later message", end: failedOnLaterMessage },
  { what: "agy ran out of quota", end: outOfQuota },
  { what: "agy finished without a word", end: finished },
  { what: "agy finished on a blank line", end: (turn: HandedTurn): Promise<void> => finished(turn, "\n") },
  { what: "agy waited on its background work", end: waitedOnItsWork },
  { what: "agy threw its reply away", end: gaveUp },
  { what: "the turn was stopped", end: stopped },
  { what: "the turn was stopped before agy was told", isTold: false, end: stopped },
  { what: "agy refused the prompt", isTold: false, end: refused },
];

// A conversation that was told of the message holds it, and goes on from there when `agy` takes it back.
test.each([
  ["was told of", false],
  ["was not told of", true],
] as const)(
  "a peer message agy %s waits for its answer after any turn without a reply",
  async (_telling, isToldAgain) => {
    for (const { what, isTold = true, end } of UNANSWERED_TURNS.filter(
      (row) => (row.isTold === false) === isToldAgain,
    )) {
      const first = await unanswered(INTERRUPTED, { isTold, end });
      const next = await reopened(first.transcript, { uuid: "u-4", words: "And the tests?" });
      const later = await reopened(next.transcript, { uuid: "u-5", words: "And the docs?" });
      const takenBack = await reopened(first.transcript, { uuid: "u-4", words: "And the tests?" }, first.map);
      const afterTakenBack = await reopened(takenBack.transcript, { uuid: "u-5", words: "And the docs?" });

      expect(first.firstPrompt, what).toContain(UNANSWERED);
      expect(next.firstPrompt, what).toContain(UNANSWERED);
      expect(next.firstPrompt.split(PEER_WORDS), what).toHaveLength(2);
      expect(later.firstPrompt, what).not.toContain(UNANSWERED);
      expect(takenBack.firstPrompt.includes(PEER_WORDS), what).toBe(isToldAgain);
      expect(afterTakenBack.firstPrompt, what).not.toContain(UNANSWERED);
    }
  },
);

test("a peer message agy answered is not handed over again when the bridge closes on that answer", async () => {
  const first = await unanswered(INTERRUPTED, {
    end: async (turn: HandedTurn): Promise<void> => {
      say(turn.agy, "Cleared it.");
      await barrier(turn.agy);
      await closedOn(turn, FINISHED);
    },
  });
  const next = await reopened(first.transcript, { uuid: "u-4", words: "And the tests?" });

  expect(first.firstPrompt).toContain(UNANSWERED);
  expect(next.firstPrompt).not.toContain(UNANSWERED);
});

test("a peer message is answered by the reply to a message sent into the turn that told agy of it", async () => {
  const first = await unanswered(INTERRUPTED, { end: repliedOnLaterMessage });
  const next = await reopened(first.transcript, { uuid: "u-4", words: "And the tests?" });

  expect(first.firstPrompt).toContain(UNANSWERED);
  expect(next.firstPrompt).not.toContain(UNANSWERED);
});

/** The person sends another message once every turn before it has its result, and `end` ends its turn. */
async function nextTurn(turn: HandedTurn, uuid: string, end: TurnEnd): Promise<void> {
  const given = turn.turns.length;
  await waitUntil(() => turn.results() === given, "the result of the turn before");
  turn.stdin.push({ type: "user", uuid, message: { role: "user", content: `Message ${uuid}` } });
  await waitUntil(() => turn.turns.length > given, "the next message given");
  turn.wakeup.emit(readStepOf(turn.agy, turn.turns.length));
  await end(turn);
}

const TURNS_AFTER_READING: readonly {
  readonly what: string;
  readonly first: TurnEnd;
  readonly later: TurnEnd;
  readonly isWaiting: boolean;
}[] = [
  { what: "a Stop, then a turn out of quota", first: stopped, later: outOfQuota, isWaiting: true },
  { what: "a Stop, then a kill", first: stopped, later: killed, isWaiting: true },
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
    what: "a Stop, then a reply while its background work goes on",
    first: stopped,
    later: (turn: HandedTurn): Promise<void> => repliedAhead(turn, "Cleared it."),
    isWaiting: false,
  },
];

test.each([
  ["still waits after words that are no reply", true],
  ["is answered by a reply, however it comes", false],
] as const)("a peer message agy was told of %s", async (_outcome, isWaiting) => {
  for (const { what, first, later } of TURNS_AFTER_READING.filter((row) => row.isWaiting === isWaiting)) {
    const handed = await unanswered(INTERRUPTED, {
      end: async (turn: HandedTurn): Promise<void> => {
        await first(turn);
        await nextTurn(turn, "u-3", later);
      },
    });
    const next = await reopened(handed.transcript, { uuid: "u-4", words: "And the tests?" });

    expect(handed.firstPrompt, what).toContain(UNANSWERED);
    expect(next.firstPrompt.includes(UNANSWERED), what).toBe(isWaiting);
  }
});

async function stoppedTwiceThenRepliedTwice(turn: HandedTurn): Promise<void> {
  await stopped(turn);
  await nextTurn(turn, "u-3", stopped);
  await nextTurn(turn, "u-4", replied);
  await nextTurn(turn, "u-5", replied);
}

test("a peer message agy was told of is answered once, by its first reply in that conversation", async () => {
  const first = await unanswered(INTERRUPTED, {
    end: stoppedTwiceThenRepliedTwice,
  });
  const next = await reopened(first.transcript, { uuid: "u-6", words: "And the tests?" });

  expect(first.firstPrompt).toContain(UNANSWERED);
  expect(next.firstPrompt).not.toContain(UNANSWERED);
  const marks = first.transcript.split("\n").filter((line) => line.includes("absorbed_mid_turn"));
  expect(marks.map((line) => line.includes('"answered":true'))).toEqual([false, true]);
});

test("a peer message agy was not told of before a Stop is told with the next message, and answered by its reply", async () => {
  const first = await unanswered(INTERRUPTED, {
    isTold: false,
    end: async (turn: HandedTurn): Promise<void> => {
      await stopped(turn);
      turn.agy.modelCalls.isReached = true;
      await nextTurn(turn, "u-3", replied);
    },
  });
  const next = await reopened(first.transcript, { uuid: "u-4", words: "And the tests?" });

  expect(first.firstPrompt).toContain(UNANSWERED);
  expect(next.firstPrompt).not.toContain(UNANSWERED);
});

test("a peer message handed only to the agy opened in place of a lost one is answered by its reply", async () => {
  const first = await unanswered(INTERRUPTED, { end: stopped });
  // The conversation that was told of it is taken back, and lost before it says anything: the next `agy` refuses it.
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
