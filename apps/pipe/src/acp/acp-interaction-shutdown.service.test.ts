import { expect, test } from "bun:test";
import { parsedRecord } from "./_acp-fake.ts";
import {
  barrier,
  closeScene,
  END_TURN,
  endedTurns,
  factLines,
  type InteractionScene,
  interactionScene,
  readStep,
  results,
  say,
  send,
  think,
} from "./_acp-interaction-scene.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { AgentAnswer } from "./acp.types.ts";

/*
 * What becomes of a turn whose `agy` is killed while it works: it is lost, whichever of its messages were read and
 * however late the reads show, and only what was typed into it and not read is given to the next `agy`.
 */

const A = "5eed0000-0000-4000-8000-0000000000a1";
const S = "5eed0000-0000-4000-8000-0000000000c3";
const RESENT = 3;
const LOST: AgentAnswer = { kind: "ended" };

/** `agy` is killed in a turn it was given `S` in, or that an unread `A` began. */
async function killedDuringTurn(
  scene: InteractionScene,
  unread: "typed" | "inbox" | "opener",
): Promise<void> {
  const [first] = scene.agys;
  send(scene, A, { seatdInbox: unread === "opener" });
  await waitUntil(() => scene.prompts.length === 1, "A given");
  if (unread !== "opener") {
    scene.wakeup.emit(readStep(scene, 1));
    think(first, "Still working");
    await barrier(first);
    send(scene, S, { seatdInbox: unread === "inbox" });
    await waitUntil(() => scene.prompts.length === 2, "S given");
  }
  for (const prompt of scene.prompts) {
    prompt.resolve(LOST);
  }
  first?.closeIncoming();
  await waitUntil(() => results(scene).length > 0, "A's result");
}

for (const { unread, uuid, given } of [
  { unread: "inbox", uuid: S, given: 2 },
  { unread: "opener", uuid: A, given: 1 },
] as const) {
  test(`a killed agy leaves an unread ${unread} unconfirmed, and it is not replayed`, async () => {
    const scene = await interactionScene({ agyCount: 2 });
    try {
      await killedDuringTurn(scene, unread);
    } finally {
      await closeScene(scene);
    }
    const removals = scene.harness.transcriptLines
      .map((line) => parsedRecord(line))
      .filter(
        (row) => row?.type === "queue-operation" && row.operation === "remove" && row.commandUuid === uuid,
      );
    expect(removals.map((row) => row?.reason)).toEqual(["inbox_unconfirmed"]);
    expect(endedTurns(scene)).toMatchObject([{ outcome: "lost", contributors: [] }]);
    expect(factLines(scene).filter((line) => line.includes(uuid) && line.includes("absorbed"))).toEqual([]);
    expect(scene.prompts).toHaveLength(given);
  });
}

for (const isInbox of [false, true]) {
  for (const readAt of ["before the end", "at the last look"] as const) {
    test(`a turn agy is killed in is lost, and its message read (inbox: ${isInbox}, read ${readAt})`, async () => {
      const scene = await interactionScene({ agyCount: 2 });
      const [first] = scene.agys;
      try {
        send(scene, A, { seatdInbox: isInbox });
        await waitUntil(() => scene.prompts.length === 1, "A given");
        think(first, "Still working");
        await barrier(first);
        if (readAt === "before the end") {
          scene.wakeup.emit(readStep(scene, 1));
        } else {
          scene.wakeup.write(readStep(scene, 1));
        }
        scene.prompts[0]?.resolve(LOST);
        first?.closeIncoming();
        await waitUntil(() => results(scene).length > 0, "A's result");
      } finally {
        await closeScene(scene);
      }
      expect(endedTurns(scene)).toMatchObject([{ opener: A, openerEvidence: "read", outcome: "lost" }]);
      expect(results(scene)).toEqual([expect.stringContaining(`${A} true `)]);
      expect(scene.prompts).toHaveLength(1);
    });
  }
}

test("of the messages a killed agy held, only the unread one that was typed runs on the next agy", async () => {
  const scene = await interactionScene({ agyCount: 2 });
  const [, second] = scene.agys;
  try {
    await killedDuringTurn(scene, "typed");
    expect(endedTurns(scene)[0]).toMatchObject({ outcome: "lost", contributors: [] });
    await waitUntil(() => scene.prompts.length === RESENT, "S given again");
    scene.wakeup.emit(readStep(scene, RESENT));
    say(second, "ACTED");
    await barrier(second);
    scene.prompts[RESENT - 1]?.resolve(END_TURN);
    await waitUntil(() => results(scene).length === 2, "S's result");
  } finally {
    await closeScene(scene);
  }
  expect(endedTurns(scene)[1]).toMatchObject({
    opener: S,
    generation: 2,
    outcome: "succeeded",
    reply: { text: "ACTED" },
  });
  expect(results(scene)[1]).toBe(`${S} false ""`);
  expect(factLines(scene).filter((line) => line.includes(S) && line.includes("absorbed"))).toEqual([]);
});
