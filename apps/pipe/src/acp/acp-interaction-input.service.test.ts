import { expect, test } from "bun:test";
import { parsedRecord } from "./_acp-fake.ts";
import {
  barrier,
  CANCELLED,
  closeScene,
  control,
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
import { parseWakeupStepsFromChunk } from "./acp-wakeup.policy.ts";

/*
 * What becomes of each input Desktop sends, as the trace tells it through the real session: one sent "later" waits
 * without a turn and then opens its own; one sent into a running turn and read by `agy` joins that turn without a turn
 * or result of its own; one withdrawn before it was given, or refused because no `agy` can run, says so once and opens
 * nothing.
 */

const A = "5eed0000-0000-4000-8000-0000000000a1";
const B = "5eed0000-0000-4000-8000-0000000000b2";
const S = "5eed0000-0000-4000-8000-0000000000c3";
const RESENT = 3;

/** agy 1.6.1 on SIGTERM: a bare end_turn, a cancelled thought in the transcript and then EOF. */
async function shutdownDuringTurn(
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
  const release = scene.wakeup.holdLooks();
  const before = scene.looks();
  scene.prompts.at(-1)?.resolve(END_TURN);
  await waitUntil(() => scene.looks() > before, "settling the native answer");
  const line = JSON.stringify({ type: "PLANNER_RESPONSE", status: "CANCELED", thinking: "Still working" });
  for (const step of parseWakeupStepsFromChunk(line)) {
    scene.wakeup.write(step);
  }
  first?.closeIncoming();
  release();
  await waitUntil(() => results(scene).length > 0, "A's result");
}

for (const { unread, uuid, given } of [
  { unread: "inbox", uuid: S, given: 2 },
  { unread: "opener", uuid: A, given: 1 },
] as const) {
  test(`a shutdown end_turn leaves an unread ${unread} unconfirmed, without replaying it`, async () => {
    const scene = await interactionScene({ agyCount: 2 });
    try {
      await shutdownDuringTurn(scene, unread);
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

test("EOF just after a cancelled planner and a bare finish cannot confirm an unread steer", async () => {
  const scene = await interactionScene();
  const [agy] = scene.agys;
  try {
    send(scene, A);
    await waitUntil(() => scene.prompts.length === 1, "the opener");
    scene.wakeup.emit(readStep(scene, 1));
    send(scene, S, { seatdInbox: true });
    await waitUntil(() => scene.prompts.length === 2, "the inbox steer");
    scene.wakeup.emit({
      kind: "planner",
      thinking: "Working",
      isCancelled: true,
      content: "",
      toolCalls: [],
      usage: undefined,
    });
    scene.prompts[1]?.resolve(END_TURN);
    agy?.closeIncoming();
    await waitUntil(() => results(scene).length > 0, "the turn ended");
  } finally {
    await closeScene(scene);
  }
  expect(endedTurns(scene)).toMatchObject([{ outcome: "lost", contributors: [] }]);
  expect(scene.harness.transcriptLines.map((line) => parsedRecord(line))).toContainEqual(
    expect.objectContaining({ commandUuid: S, reason: "inbox_unconfirmed" }),
  );
});

test("a shutdown end_turn is not a read: only the unread steer runs on the replacement", async () => {
  const scene = await interactionScene({ agyCount: 2 });
  const [, second] = scene.agys;
  try {
    await shutdownDuringTurn(scene, "typed");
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

test("stdin EOF waits for an inbox opener's verdict after a failed typed steer", async () => {
  const scene = await interactionScene();
  send(scene, A, { seatdInbox: true });
  await waitUntil(() => scene.prompts.length === 1, "inbox opener");
  send(scene, B);
  await waitUntil(() => scene.prompts.length === 2, "typed steer");
  scene.prompts[1]?.resolve({ kind: "refused", code: -32_603, message: "Internal error" });
  await waitUntil(() => scene.prompts.length === RESENT, "the failed steer given again");
  await closeScene(scene);
  expect(scene.harness.transcriptLines.map((line) => parsedRecord(line))).toContainEqual(
    expect.objectContaining({ commandUuid: A, reason: "inbox_unconfirmed" }),
  );
  expect(factLines(scene)).toContain(`input ${A} uncertain turn-1 g1`);
});

test("a joined retry read in the dying agent's transcript is not sent to its replacement", async () => {
  const scene = await interactionScene({ agyCount: 2 });
  const [first, second] = scene.agys;
  const joined = 4;
  try {
    send(scene, A);
    await waitUntil(() => scene.prompts.length === 1, "first turn");
    scene.wakeup.emit(readStep(scene, 1));
    send(scene, B);
    send(scene, S);
    await waitUntil(() => scene.prompts.length === RESENT, "both steers given");
    await control(scene, "stop", { subtype: "interrupt" });
    scene.prompts.at(-1)?.resolve(CANCELLED);
    await waitUntil(() => scene.prompts.length === joined, "combined retry");
    scene.wakeup.write(readStep(scene, joined));
    first?.closeIncoming();
    scene.prompts.at(-1)?.resolve({ kind: "ended" });
    await waitUntil(() => results(scene).length === 2 || scene.prompts.length > joined, "retry decided");
  } finally {
    await closeScene(scene);
  }
  expect(second?.calls.filter((call) => call.method === "session/prompt")).toEqual([]);
  expect(endedTurns(scene).at(-1)).toMatchObject({
    opener: B,
    openerEvidence: "read",
    outcome: "lost",
    contributors: [{ input: S, evidence: "read" }],
  });
});

test("a message sent later waits with no turn while the first runs, then opens a turn of its own", async () => {
  const scene = await interactionScene();
  const [agy] = scene.agys;
  try {
    send(scene, A);
    await waitUntil(() => scene.prompts.length === 1, "A given to agy");
    send(scene, B, { priority: "later" });
    await waitUntil(() => factLines(scene).includes(`input ${B} admitted - g-`), "B admitted");
    const whileWaiting = factLines(scene).filter((line) => line.includes(B));
    say(agy, "A done.");
    scene.prompts[0]?.resolve(END_TURN);
    await waitUntil(() => scene.prompts.length === 2, "B given to agy");
    say(agy, "B done.");
    scene.prompts[1]?.resolve(END_TURN);
    await waitUntil(() => results(scene).length === 2, "both results");

    expect(whileWaiting).toEqual([`input ${B} admitted - g-`]);
  } finally {
    await closeScene(scene);
  }

  expect(factLines(scene).filter((line) => line.includes(B) || line.includes("turn-2"))).toEqual([
    `input ${B} admitted - g-`,
    `input ${B} dispatched - g1`,
    `turn turn-2 opened by ${B} g1`,
    `input ${B} entered turn-2 g1`,
    `turn turn-2 ended by ${B} g1`,
  ]);
  expect(endedTurns(scene).map((turn) => [turn.opener, turn.reply?.text])).toEqual([
    [A, "A done."],
    [B, "B done."],
  ]);
  expect(results(scene)).toEqual([`${A} false ""`, `${B} false ""`]);
});

test("a message sent into a running turn and read by agy joins that turn, with no turn or result of its own", async () => {
  const scene = await interactionScene();
  const [agy] = scene.agys;
  try {
    send(scene, A);
    await waitUntil(() => scene.prompts.length === 1, "A given to agy");
    send(scene, S);
    await waitUntil(() => scene.prompts.length === 2, "S given to agy");
    scene.wakeup.emit(readStep(scene, 2));
    await waitUntil(() => factLines(scene).includes(`input ${S} absorbed turn-1 g1`), "S read");
    say(agy, "Both answered.");
    scene.prompts[1]?.resolve(END_TURN);
    await waitUntil(() => results(scene).length === 1, "the turn's result");
  } finally {
    await closeScene(scene);
  }

  expect(factLines(scene).filter((line) => line.startsWith("turn"))).toEqual([
    `turn turn-1 opened by ${A} g1`,
    `turn turn-1 ended by ${A} g1`,
  ]);
  const [turn] = endedTurns(scene);
  expect(turn).toMatchObject({ outcome: "succeeded", reply: { text: "Both answered." } });
  expect(turn?.contributors).toEqual([{ input: S, evidence: "read" }]);
  expect(results(scene)).toEqual([`${A} false ""`]);
});

test("a waiting message Desktop withdraws is withdrawn once, never given to agy", async () => {
  const scene = await interactionScene();
  try {
    send(scene, A);
    await waitUntil(() => scene.prompts.length === 1, "A given to agy");
    send(scene, B, { priority: "later" });
    await waitUntil(() => factLines(scene).includes(`input ${B} admitted - g-`), "B admitted");
    const withdrawal = Object.fromEntries([
      ["subtype", "cancel_async_message"],
      ["message_uuid", B],
    ]);
    await control(scene, "cancel-1", withdrawal);
    scene.prompts[0]?.resolve(END_TURN);
    await waitUntil(() => results(scene).length === 1, "A's result");
  } finally {
    await closeScene(scene);
  }

  expect(factLines(scene).filter((line) => line.includes(B))).toEqual([
    `input ${B} admitted - g-`,
    `input ${B} withdrawn - g-`,
  ]);
  expect(scene.prompts).toHaveLength(1);
});

test("a message no agy can be started for is dropped once, opening no turn, and Desktop is told of the failure", async () => {
  const scene = await interactionScene({ workingStarts: 0 });
  try {
    send(scene, A);
    await waitUntil(() => results(scene).length === 1, "A's result");
  } finally {
    await closeScene(scene);
  }

  expect(factLines(scene)).toEqual([`input ${A} admitted - g-`, `input ${A} dropped - g-`]);
  expect(results(scene)[0]).toStartWith(`${A} true`);
});
