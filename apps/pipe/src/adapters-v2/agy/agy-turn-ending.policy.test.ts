import { expect, test } from "bun:test";
import type { TurnEndedFact } from "../../acp/acp-interaction.types.ts";
import { endingOf } from "./agy-turn-ending.policy.ts";

const NOTICE = "\n⚠ Individual quota reached. Resets in 114h.";
const NOTHING = { error: undefined, said: "" };

function ended(text: string): TurnEndedFact {
  return {
    source: "session",
    seq: 1,
    generation: 1,
    kind: "turn",
    status: "ended",
    turn: "turn-1",
    opener: "u1",
    openerEvidence: "read",
    contributors: [],
    unconfirmed: [],
    outcome: "succeeded",
    stopReason: "end_turn",
    reply: { text, evidence: "protocol" },
  };
}

test("what agy says when it cannot go on is no reply", () => {
  const { end, detail } = endingOf(ended(NOTICE), NOTHING);
  expect([end.outcome, end.reply, detail]).toEqual(["failed", undefined, NOTICE.trim()]);
  expect(endingOf(ended(`${NOTICE}\n`), NOTHING).detail).toBe(NOTICE.trim());
  // As part of an answer it is what was said.
  const quoted = ended(`It says:${NOTICE}`);
  expect(endingOf(quoted, NOTHING).end).toEqual(quoted);
});

test("a turn that did not succeed says what went wrong, or else as much as it had said", () => {
  const failed: TurnEndedFact = { ...ended(""), outcome: "failed", reply: undefined };
  expect(endingOf(failed, { error: "the model is down", said: "so far" }).detail).toBe("the model is down");
  expect(endingOf(failed, { error: undefined, said: " so far " }).detail).toBe("so far");
});
