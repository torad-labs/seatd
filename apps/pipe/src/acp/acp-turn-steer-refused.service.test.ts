import { expect, test } from "bun:test";
import { type FakeAgy, updateEnvelope } from "./_acp-fake.ts";
import {
  agyReads,
  backgroundTheSuite,
  countOf,
  createSteerableAgy,
  isReplayOf,
  PEER_ORIGIN,
  promptCalls,
  readStepOf,
  SETTLE_MS,
  type SteerWorld,
  startTurn,
  UNEXPLAINED_ERROR,
  UNSTEERED_WAIT_MS,
} from "./_acp-steer-scene.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { AcpAnswer } from "./acp.types.ts";

/*
 * A peer message steered into a running turn whose request `agy` then fails without saying why. Its sender was
 * already told `delivered`, so the message goes back to the queue at once, in its place, and is given again. If
 * `agy`'s transcript shows it read the message, before the failure or at any moment before it is given again, `agy`
 * has it and a second time would make it act twice: it is not given again. A peer message `agy` turns away at the
 * door is in `acp-turn-steer.service.test.ts`; what the turn itself does meanwhile is in
 * `acp-turn-steer-unread.service.test.ts`.
 */

const END: AcpAnswer = { kind: "result", result: { stopReason: "end_turn" } };
const LOST: AcpAnswer = { kind: "ended" };
const SECOND = 2;
const THIRD = 3;
const AFTER_THE_ANSWER_MS = 20;

function timesGiven(agy: FakeAgy, words: string): number {
  return promptCalls(agy).filter((call) => JSON.stringify(call.prompt).includes(words)).length;
}

/** Which steered peer message each prompt `agy` was given carried, in the order it was given them. */
function givenInOrder(agy: FakeAgy): readonly string[] {
  return promptCalls(agy)
    .map((call) => JSON.stringify(call.prompt))
    .flatMap((prompt) => ["First peer", "Second peer"].filter((words) => prompt.includes(words)));
}

function failedTurns(world: SteerWorld): number {
  return countOf(world.harness.emitted, (line) => line.type === "result" && line.is_error === true);
}

function pushPeer(world: SteerWorld, uuid: string, content: string): void {
  world.stdin.push({
    type: "user",
    uuid,
    origin: PEER_ORIGIN,
    message: { role: "user", content },
  });
}

/** A turn is running and a peer message steered into it was given to `agy`, which holds its request open. */
async function peerSteer(later: (index: number) => Promise<AcpAnswer> | AcpAnswer = () => END): Promise<{
  readonly world: SteerWorld;
  readonly firstPrompt: PromiseWithResolvers<AcpAnswer>;
  readonly steered: PromiseWithResolvers<AcpAnswer>;
}> {
  const firstPrompt = Promise.withResolvers<AcpAnswer>();
  const steered = Promise.withResolvers<AcpAnswer>();
  const agy = createSteerableAgy(firstPrompt, (index) => {
    if (index === SECOND) {
      return steered.promise;
    }
    return later(index);
  });
  const world = await startTurn(agy, { firstPrompt, canSteerTurns: true });
  pushPeer(world, "t-1", "First peer");
  await waitUntil(() => promptCalls(agy).length === SECOND);
  return { world, firstPrompt, steered };
}

/** The turn ends as `agy` ended it, and anything that went back to the queue has had the time to run. */
async function endTheTurn(world: SteerWorld, firstPrompt: PromiseWithResolvers<AcpAnswer>): Promise<void> {
  firstPrompt.resolve(END);
  await waitUntil(() => countOf(world.harness.emitted, (line) => line.type === "result") >= 1);
  await Bun.sleep(UNSTEERED_WAIT_MS);
  world.stdin.end();
  await world.running;
}

test("a peer message agy read just before it failed the request, in a step the bridge had not yet looked at, is given once", async () => {
  const { world, firstPrompt, steered } = await peerSteer();
  world.wakeup.write(readStepOf(world.agy, SECOND));
  steered.resolve(UNEXPLAINED_ERROR);
  await Bun.sleep(UNSTEERED_WAIT_MS);
  // agy's next reply is when a message still in the queue would be given again.
  backgroundTheSuite(world);
  await Bun.sleep(UNSTEERED_WAIT_MS);
  await endTheTurn(world, firstPrompt);

  expect(timesGiven(world.agy, "First peer")).toBe(1);
  expect(failedTurns(world)).toBe(0);
  expect(countOf(world.harness.emitted, isReplayOf("t-1"))).toBe(1);
});

test("a peer message whose read agy writes only after it failed the request is given once", async () => {
  const { world, firstPrompt, steered } = await peerSteer();
  steered.resolve(UNEXPLAINED_ERROR);
  await Bun.sleep(AFTER_THE_ANSWER_MS);
  agyReads(world, SECOND);
  await Bun.sleep(UNSTEERED_WAIT_MS);
  await endTheTurn(world, firstPrompt);

  expect(timesGiven(world.agy, "First peer")).toBe(1);
  expect(failedTurns(world)).toBe(0);
  expect(countOf(world.harness.emitted, isReplayOf("t-1"))).toBe(1);
});

test("a peer message agy read is given once, though its request fails after a later one was steered", async () => {
  const later = Promise.withResolvers<AcpAnswer>();
  const { world, firstPrompt, steered } = await peerSteer((index) => {
    if (index === THIRD) {
      return later.promise;
    }
    return END;
  });
  agyReads(world, SECOND);
  pushPeer(world, "t-2", "Second peer");
  await waitUntil(() => promptCalls(world.agy).length === THIRD);
  agyReads(world, THIRD);
  steered.resolve(UNEXPLAINED_ERROR);
  await Bun.sleep(SETTLE_MS);
  later.resolve(END);
  await endTheTurn(world, firstPrompt);

  expect(timesGiven(world.agy, "First peer")).toBe(1);
  expect(failedTurns(world)).toBe(0);
  expect(countOf(world.harness.emitted, isReplayOf("t-1"))).toBe(1);
});

test("a peer message agy read, whose request then fails, is not given again and does not end the turn as an error", async () => {
  const { world, firstPrompt, steered } = await peerSteer();
  agyReads(world, SECOND);
  steered.resolve(UNEXPLAINED_ERROR);
  await Bun.sleep(SETTLE_MS);
  await endTheTurn(world, firstPrompt);

  expect(timesGiven(world.agy, "First peer")).toBe(1);
  expect(failedTurns(world)).toBe(0);
});

test("a peer message agy read is not given again when agy's conversation is lost just after it failed the request", async () => {
  const { world, firstPrompt, steered } = await peerSteer();
  agyReads(world, SECOND);
  steered.resolve(UNEXPLAINED_ERROR);
  await Bun.sleep(SETTLE_MS);
  firstPrompt.resolve(LOST);
  await waitUntil(() => countOf(world.harness.emitted, (line) => line.type === "result") >= 1);
  await Bun.sleep(UNSTEERED_WAIT_MS);
  world.stdin.end();
  await world.running;

  expect(timesGiven(world.agy, "First peer")).toBe(1);
});

test("a peer message agy read while a command ran, whose request failed before Desktop was shown it, is shown once after the command's result and not given again", async () => {
  const firstPrompt = Promise.withResolvers<AcpAnswer>();
  const steered = Promise.withResolvers<AcpAnswer>();
  const agy = createSteerableAgy(firstPrompt, (index) => {
    if (index === SECOND) {
      return steered.promise;
    }
    return END;
  });
  const world = await startTurn(agy, { firstPrompt, canSteerTurns: true });
  agy.emit(
    updateEnvelope({
      sessionUpdate: "tool_call",
      toolCallId: "cmd-1",
      title: "run_command",
      kind: "execute",
    }),
  );
  await waitUntil(() => JSON.stringify(world.harness.emitted).includes("cmd-1"));
  pushPeer(world, "t-1", "First peer");
  await waitUntil(() => promptCalls(agy).length === SECOND);
  steered.resolve(UNEXPLAINED_ERROR);
  await Bun.sleep(AFTER_THE_ANSWER_MS);
  agyReads(world, SECOND);
  const shownWhileTheCommandRan = countOf(world.harness.emitted, isReplayOf("t-1"));
  agy.emit(
    updateEnvelope({
      sessionUpdate: "tool_call_update",
      toolCallId: "cmd-1",
      status: "completed",
      rawOutput: "ok",
    }),
  );
  await waitUntil(
    () => countOf(world.harness.emitted, isReplayOf("t-1")) === 1,
    "the message shown at Desktop",
  );
  await endTheTurn(world, firstPrompt);

  expect(shownWhileTheCommandRan).toBe(0);
  expect(timesGiven(agy, "First peer")).toBe(1);
  expect(countOf(world.harness.emitted, isReplayOf("t-1"))).toBe(1);
});

test("a peer message whose request fails unexplained, and whose read never shows, is given again, and shown once", async () => {
  const { world, firstPrompt, steered } = await peerSteer();
  steered.resolve(UNEXPLAINED_ERROR);
  await Bun.sleep(UNSTEERED_WAIT_MS);
  await endTheTurn(world, firstPrompt);

  expect(timesGiven(world.agy, "First peer")).toBe(SECOND);
  expect(failedTurns(world)).toBe(0);
  expect(countOf(world.harness.emitted, isReplayOf("t-1"))).toBe(1);
});

test("a peer message whose request failed is still run when Desktop closes its input as the turn ends", async () => {
  const { world, firstPrompt, steered } = await peerSteer();
  steered.resolve(UNEXPLAINED_ERROR);
  await Bun.sleep(SETTLE_MS);
  firstPrompt.resolve(END);
  world.stdin.end();
  await world.running;

  expect(timesGiven(world.agy, "First peer")).toBe(SECOND);
  expect(countOf(world.harness.emitted, (line) => line.type === "result")).toBe(SECOND);
});

test("a peer message sent just after agy failed an earlier one's request does not reach agy before it", async () => {
  const { world, firstPrompt, steered } = await peerSteer();
  steered.resolve(UNEXPLAINED_ERROR);
  await Bun.sleep(SETTLE_MS);
  pushPeer(world, "t-2", "Second peer");
  await Bun.sleep(UNSTEERED_WAIT_MS);
  firstPrompt.resolve(END);
  await waitUntil(() => timesGiven(world.agy, "Second peer") === 1, "the second message given to agy");
  world.stdin.end();
  await world.running;

  expect(givenInOrder(world.agy)).toEqual(["First peer", "First peer", "Second peer"]);
});
