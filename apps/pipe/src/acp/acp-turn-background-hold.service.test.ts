import { expect, test } from "bun:test";
import { choiceQuestion, commandAsk } from "./_acp-agent-surface-rows.ts";
import { announced, answered, answersTo, replied, resultsOf, written } from "./_acp-background-turn-scene.ts";
import { cardRequests, closeTurn, openTurn, quiet } from "./_acp-background-turn-world.ts";
import { updateOf } from "./_acp-fake-connection.ts";
import { wasDrawn } from "./_acp-steer-scene.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { JsonRecord } from "./acp.types.ts";
import { wireObject } from "./acp-json.policy.ts";

/*
 * What still holds a person's turn on `agy` now that the turn ends at `agy`'s reply whatever calls are open
 * (`acp-turn-background-end.service.test.ts`): `agy` still working, with no reply yet, however long a foreground
 * command runs; a permission or question card Desktop has not answered; and text `agy` writes before a call in the
 * same step, which is no reply. Each waits past the reply's settle wait, so a turn that would end has ended.
 */

const STATUS = "git status --short";
const CLEAN = "nothing to commit, working tree clean";
const LOOKING = "Let me look at the tree first.";
/** A card of each kind `agy` can ask Desktop to show: leave to run a call, and a question. */
const CARDS = [
  { name: "permission", news: commandAsk("ask-1") },
  { name: "question", news: choiceQuestion("ask-1") },
] as const;

function resultCount(emitted: readonly JsonRecord[]): number {
  return resultsOf(emitted).length;
}

test("neither a foreground call nor the text preceding it in its step is a reply", async () => {
  for (const text of ["", LOOKING]) {
    const { world, lines } = await openTurn();
    try {
      const { emitted } = world.harness;
      if (text !== "") {
        world.agy.emit(updateOf({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } }));
        await waitUntil(() => wasDrawn(world, text), "the text drawn");
      }
      written(world, lines.plan([STATUS], text));
      await announced(world, "call-fg", STATUS);
      await quiet(world);
      const whileRunning = resultCount(emitted);
      answered(world, "call-fg", CLEAN);
      written(world, lines.finish(CLEAN));
      if (text === "") {
        await quiet(world);
      }
      expect([whileRunning, resultCount(emitted)], `preface: ${text}`).toEqual([0, 0]);
      await replied(world, lines, "The tree is clean.");
      await quiet(world);
      await waitUntil(() => resultCount(emitted) === 1, "the turn's end at agy's reply");
      expect(answersTo(emitted, "call-fg"), `preface: ${text}`).toEqual([expect.stringContaining(CLEAN)]);
    } finally {
      await closeTurn(world);
    }
  }
});

test("a reply leaves the turn open until the outstanding card is answered", async () => {
  for (const card of CARDS) {
    const { world, lines } = await openTurn();
    try {
      world.agy.emit(card.news);
      await waitUntil(() => cardRequests(world.harness.emitted).length === 1, `the ${card.name} card`);
      await replied(world, lines, "Waiting on your answer.");
      await quiet(world);
      const whileOpen = resultCount(world.harness.emitted);
      const [requestId] = cardRequests(world.harness.emitted);
      world.stdin.push({
        type: "control_response",
        response: wireObject([
          ["subtype", "success"],
          ["request_id", requestId ?? ""],
          ["response", { behavior: "deny", message: "No." }],
        ]),
      });
      await quiet(world);
      await waitUntil(
        () => resultCount(world.harness.emitted) === 1,
        "the turn's end once the card is answered",
      );
      expect(whileOpen, card.name).toBe(0);
    } finally {
      await closeTurn(world);
    }
  }
});
