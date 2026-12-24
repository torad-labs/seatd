import { expect, test } from "bun:test";
import { answeredTurn, desktopResult, witnessed } from "./_check-interaction-witness.ts";
import { firstAnswerMeasure } from "./check-interaction.policy.ts";
import { observationsOf } from "./check-kept.policy.ts";
import type { Verdict } from "./check-result.types.ts";
import type { Observation, SentMessage } from "./check-timeline.types.ts";

/*
 * Whether the first message's own turn answered it, judged from timelines that say the same words in different turns.
 * This protects the person's reading of a reply check: it passes only on the first message's one successful turn,
 * entered on the connection it ended on, whose final reply said the word, with Desktop given one result for the
 * message that is no error, even an empty one. A self, foreign, ownerless or error result, a stop, a second success,
 * a wrong connection or final text, or a witness that is missing or unreadable can never pass it.
 */

const FIRST: SentMessage = { label: "the first message", uuid: "u-first", marker: "m-first", reply: "DONE" };
const LATER = "u-later";
/** When the witness kept a run's turns, when Desktop was given a result, and when a second one. */
const KEPT_AT = 10;
const RESULT_AT = 11;
const SECOND_RESULT_AT = 12;

interface Case {
  readonly name: string;
  readonly timeline: readonly Observation[];
  readonly verdict: Verdict;
  readonly note: string;
}

const SENT: Observation = { at: 0, source: "desktopIn", record: { type: "user", uuid: FIRST.uuid } };

/** The first message's own turn, answered DONE, and its one successful result. */
const OWN: readonly Observation[] = [
  SENT,
  ...witnessed(KEPT_AT, (told) => answeredTurn(told, { opener: FIRST.uuid, reply: "All DONE." })),
  desktopResult(RESULT_AT, { uuid: FIRST.uuid }),
];

/** A driver line from the timeline with the ended turn's generation set to `generation`. */
function onGeneration(observations: readonly Observation[], generation: number): readonly Observation[] {
  return observations.map((observation) => {
    if (observation.record.status !== "ended") {
      return observation;
    }
    return { ...observation, record: { ...observation.record, generation } };
  });
}

const CASES: readonly Case[] = [
  {
    name: "its own turn, whose reply said the word, with an empty successful result",
    timeline: OWN,
    verdict: "passed",
    note: "its turn's final reply said DONE, and Desktop's one result for it succeeded",
  },
  {
    name: "agy's own turn said the word, and the first message's turn was stopped",
    timeline: [
      SENT,
      ...witnessed(KEPT_AT, (told) => {
        answeredTurn(told, { opener: null, reply: "DONE" });
        answeredTurn(told, { opener: FIRST.uuid, reply: "DONE", outcome: "interrupted" });
      }),
      desktopResult(RESULT_AT, { uuid: undefined }),
      desktopResult(SECOND_RESULT_AT, { uuid: FIRST.uuid }),
    ],
    verdict: "failed",
    note: "the first message's turn ended interrupted, not in success",
  },
  {
    name: "another message's turn said the word, and the first message's turn never ended",
    timeline: [
      SENT,
      ...witnessed(KEPT_AT, (told) => answeredTurn(told, { opener: LATER, reply: "DONE" })),
      desktopResult(RESULT_AT, { uuid: LATER }),
    ],
    verdict: "unanswered",
    note: "no turn the first message opened ended",
  },
  {
    name: "its turn said the word, but Desktop's only result names no message",
    timeline: [...OWN.slice(0, -1), desktopResult(RESULT_AT, { uuid: undefined })],
    verdict: "failed",
    note: "Desktop was given no result for the first message",
  },
  {
    name: "its turn said the word, but Desktop's result for it is an error",
    timeline: [...OWN.slice(0, -1), desktopResult(RESULT_AT, { uuid: FIRST.uuid, isError: true })],
    verdict: "failed",
    note: "Desktop's result for the first message is an error",
  },
  {
    name: "Desktop was given two results for it",
    timeline: [...OWN, desktopResult(SECOND_RESULT_AT, { uuid: FIRST.uuid })],
    verdict: "failed",
    note: "Desktop was given 2 results for the first message",
  },
  {
    name: "two turns it opened both ended in success",
    timeline: [
      SENT,
      ...witnessed(KEPT_AT, (told) => {
        answeredTurn(told, { opener: FIRST.uuid, reply: "DONE" });
        answeredTurn(told, { opener: FIRST.uuid, reply: "DONE" });
      }),
      desktopResult(RESULT_AT, { uuid: FIRST.uuid }),
    ],
    verdict: "failed",
    note: "2 turns the first message opened ended in success",
  },
  {
    name: "its turn's final reply did not say the word, though its progress did",
    timeline: [
      SENT,
      ...witnessed(KEPT_AT, (told) => {
        const { trace, connection } = told;
        trace.admit(FIRST.uuid, { origin: "desktop", isAnonymous: false });
        trace.dispatch(connection, [FIRST.uuid]);
        trace.openTurn(connection, FIRST.uuid);
        trace.turnOutput(connection, { kind: "text", text: "DONE soon, first a look." });
        trace.turnOutput(connection, { kind: "call" });
        trace.turnOutput(connection, { kind: "text", text: "Nothing to report." });
        trace.confirm(connection, { input: FIRST.uuid, evidence: "protocol" });
        trace.endTurn(connection, { opener: FIRST.uuid, outcome: "succeeded", stopReason: "end_turn" });
      }),
      desktopResult(RESULT_AT, { uuid: FIRST.uuid }),
    ],
    verdict: "failed",
    note: "its turn's final reply did not say DONE",
  },
  {
    name: "nothing confirmed it entered its turn",
    timeline: [
      SENT,
      ...witnessed(KEPT_AT, (told) =>
        answeredTurn(told, { opener: FIRST.uuid, reply: "DONE", isConfirmed: false }),
      ),
      desktopResult(RESULT_AT, { uuid: FIRST.uuid }),
    ],
    verdict: "failed",
    note: "nothing confirmed the first message entered its turn",
  },
  {
    name: "its turn ended on another connection than it entered on",
    timeline: onGeneration(OWN, 2),
    verdict: "failed",
    note: "the first message entered its turn on another connection than the turn ended on",
  },
  {
    name: "the run kept no witness, as one kept before the witness existed",
    timeline: [SENT, desktopResult(RESULT_AT, { uuid: FIRST.uuid })],
    verdict: "unanswered",
    note: "identity unavailable: the run kept no driver witness",
  },
  {
    name: "the run's witness does not read",
    timeline: [
      SENT,
      { at: KEPT_AT, source: "driver", record: { kind: "turn" } },
      desktopResult(RESULT_AT, { uuid: FIRST.uuid }),
    ],
    verdict: "unanswered",
    note: "identity unavailable: the run kept no driver witness",
  },
];

test("live and kept timelines require the same single confirmed turn, final reply and successful result", () => {
  for (const each of CASES) {
    const kept = observationsOf(each.timeline.map((observation) => JSON.stringify(observation)).join("\n"));

    const live = firstAnswerMeasure(each.timeline, FIRST);

    expect([live.verdict, live.note], each.name).toEqual([each.verdict, each.note]);
    expect(firstAnswerMeasure(kept, FIRST), each.name).toEqual(live);
  }
});
