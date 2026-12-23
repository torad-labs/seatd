import { expect, test } from "bun:test";
import { parsedRecord } from "./_acp-fake.ts";
import {
  barrier,
  closeScene,
  END_TURN,
  endedTurns,
  factLines,
  frames,
  type InteractionScene,
  interactionScene,
  readStep,
  results,
  say,
  send,
  think,
} from "./_acp-interaction-scene.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { AcpSessionDeps } from "./acp.types.ts";
import { runAcpSession } from "./acp-session.service.ts";
import { parseWakeupStepsFromChunk } from "./acp-wakeup.policy.ts";

/*
 * What becomes of a turn whose `agy` is killed while it works. As recorded live, agy 1.6.1 answers a SIGTERM with a
 * bare end_turn, records a cancelled planner step up to 152 ms later and closes stdout within 386 ms. That turn is
 * lost, whichever of its messages were read and whichever record the bridge sees first. A bare end_turn with only one
 * of the other two is `agy`'s own word that the turn ended.
 */

const A = "5eed0000-0000-4000-8000-0000000000a1";
const S = "5eed0000-0000-4000-8000-0000000000c3";
const RESENT = 3;
/** Longer than a test may run, so a turn that ends was let go early: by EOF, or by a finish that says enough. */
const UNREACHED_SETTLE_MS = 60_000;

/** What agy 1.6.1 records of the step a SIGTERM cut short, seen at once or at the turn's next look. */
function cancelThought(scene: InteractionScene, seen: "emit" | "write"): void {
  const line = JSON.stringify({ type: "PLANNER_RESPONSE", status: "CANCELED", thinking: "Still working" });
  for (const step of parseWakeupStepsFromChunk(line)) {
    scene.wakeup[seen](step);
  }
}

/** A scene whose turns wait past the test's end for a shutdown, unless something ends that wait. */
function patientScene(): Promise<InteractionScene> {
  return interactionScene({
    agyCount: 2,
    protocol: (deps: AcpSessionDeps, ...rest): Promise<void> =>
      runAcpSession({ ...deps, readSettleMs: UNREACHED_SETTLE_MS }, ...rest),
  });
}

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
  cancelThought(scene, "write");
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

/** `agy` answers its only prompt with a bare end_turn, and the turn takes its last look before `after` happens. */
async function bareFinish(
  scene: InteractionScene,
  options: {
    readonly isInbox: boolean;
    readonly readAt: "before the answer" | "at the last look" | "after the last look";
    after(): void;
  },
): Promise<void> {
  send(scene, A, { seatdInbox: options.isInbox });
  await waitUntil(() => scene.prompts.length === 1, "A given");
  if (options.readAt === "before the answer") {
    scene.wakeup.emit(readStep(scene, 1));
  } else if (options.readAt === "at the last look") {
    scene.wakeup.write(readStep(scene, 1));
  }
  const before = scene.looks();
  scene.prompts[0]?.resolve(END_TURN);
  await waitUntil(() => scene.looks() > before, "the turn's last look");
  if (options.readAt === "after the last look") {
    scene.wakeup.write(readStep(scene, 1));
  }
  options.after();
  await waitUntil(() => results(scene).length > 0, "A's result");
}

for (const isInbox of [false, true]) {
  for (const readAt of ["before the answer", "at the last look", "after the last look"] as const) {
    test(`a killed agy's bare end_turn loses the turn (inbox: ${isInbox}, read ${readAt})`, async () => {
      const scene = await patientScene();
      try {
        await bareFinish(scene, {
          isInbox,
          readAt,
          after: (): void => {
            cancelThought(scene, "write");
            scene.agys[0]?.closeIncoming();
          },
        });
      } finally {
        await closeScene(scene);
      }
      expect(endedTurns(scene)).toMatchObject([{ opener: A, openerEvidence: "read", outcome: "lost" }]);
      expect(results(scene)).toEqual([expect.stringContaining(`${A} true `)]);
      expect(scene.prompts).toHaveLength(1);
    });
  }
}

test("a killed agy's last records still count when its stdout closes right behind its answer", async () => {
  const scene = await patientScene();
  try {
    send(scene, A);
    await waitUntil(() => scene.prompts.length === 1, "A given");
    scene.wakeup.write(readStep(scene, 1));
    cancelThought(scene, "write");
    scene.prompts[0]?.resolve(END_TURN);
    scene.agys[0]?.closeIncoming();
    await waitUntil(() => results(scene).length > 0, "A's result");
  } finally {
    await closeScene(scene);
  }
  expect(endedTurns(scene)).toMatchObject([{ opener: A, openerEvidence: "read", outcome: "lost" }]);
  expect(scene.prompts).toHaveLength(1);
});

test("a finish that carries usage ends the turn without waiting for a shutdown", async () => {
  const scene = await patientScene();
  try {
    send(scene, A);
    await waitUntil(() => scene.prompts.length === 1, "A given");
    scene.wakeup.emit(readStep(scene, 1));
    const usage = { inputTokens: 10, outputTokens: 2 };
    scene.prompts[0]?.resolve({ kind: "result", result: { stopReason: "end_turn", usage } });
    await waitUntil(() => results(scene).length > 0, "A's result");
  } finally {
    await closeScene(scene);
  }
  expect(endedTurns(scene)).toMatchObject([{ opener: A, outcome: "succeeded" }]);
});

test("a bare end_turn stands when agy closes with no cancelled step", async () => {
  const scene = await patientScene();
  try {
    await bareFinish(scene, {
      isInbox: false,
      readAt: "before the answer",
      after: (): void => scene.agys[0]?.closeIncoming(),
    });
  } finally {
    await closeScene(scene);
  }
  expect(endedTurns(scene)).toMatchObject([{ opener: A, outcome: "succeeded" }]);
});

test("a bare end_turn stands when agy cancelled a step and is still there", async () => {
  const scene = await interactionScene();
  try {
    await bareFinish(scene, {
      isInbox: false,
      readAt: "before the answer",
      after: (): void => cancelThought(scene, "write"),
    });
  } finally {
    await closeScene(scene);
  }
  expect(endedTurns(scene)).toMatchObject([{ opener: A, outcome: "succeeded" }]);
});

test("a session that closes before a bare end_turn is settled loses the turn and shows no unread message", async () => {
  const shutdown = Promise.withResolvers<void>();
  const scene = await interactionScene({
    protocol: (deps: AcpSessionDeps, lines: AsyncIterable<string>): Promise<void> =>
      runAcpSession(deps, lines, { shutdown: shutdown.promise }),
  });
  send(scene, A);
  await waitUntil(() => scene.prompts.length === 1, "A given");
  scene.wakeup.emit(readStep(scene, 1));
  send(scene, S);
  await waitUntil(() => scene.prompts.length === 2, "S given");
  const release = scene.wakeup.holdLooks();
  const before = scene.looks();
  scene.prompts[1]?.resolve(END_TURN);
  await waitUntil(() => scene.looks() > before, "the turn's last look");
  shutdown.resolve();
  await scene.running;
  release();
  await waitUntil(() => results(scene).length > 0, "A's result");
  expect(results(scene)).toEqual([expect.stringContaining(`${A} true `)]);
  expect(endedTurns(scene)).toMatchObject([{ opener: A, outcome: "lost" }]);
  expect(frames(scene).filter((line) => line.type === "user" && line.uuid === S)).toEqual([]);
});

test("EOF just after a cancelled planner and a bare finish cannot confirm an unread steer", async () => {
  const scene = await interactionScene();
  const [agy] = scene.agys;
  try {
    send(scene, A);
    await waitUntil(() => scene.prompts.length === 1, "the opener");
    scene.wakeup.emit(readStep(scene, 1));
    send(scene, S, { seatdInbox: true });
    await waitUntil(() => scene.prompts.length === 2, "the inbox steer");
    cancelThought(scene, "emit");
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
