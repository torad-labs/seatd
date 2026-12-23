import { expect, test } from "bun:test";
import { settled } from "./_acp-background-turn-world.ts";
import { controlLine, findControlReply, updateEnvelope } from "./_acp-fake.ts";
import {
  CANCELLED,
  END_TURN,
  promptsOf,
  promptTextOf,
  type ReadScene,
  type SeenAgy,
  startReadScene,
} from "./_acp-steer-read-scene.ts";
import { echoesOf, queueRecordsOf, shownOf } from "./_acp-steer-read-shown.ts";
import { agyReads, createSteerableAgy, startTurn } from "./_acp-steer-scene.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { AcpAnswer } from "./acp.types.ts";

/*
 * A message the person sends while `agy` is in a step is given to `agy` at once, but `agy` reads it only when that step
 * ends, which its transcript shows. Desktop keeps such a message in its waiting band until it is told the message was
 * taken in (its echo), so the echo comes at `agy`'s read and never before, in the order the messages were sent. A Stop
 * or `agy` exiting before the read leaves the message unread: it is not shown as taken in then, and it becomes the next
 * turn at once, shown when `agy` reads it.
 */

const TASK = "mac/task-7";
const THIRD = 3;
const FOURTH = 4;
const JOINED_ASIDES = /First aside.*Second aside/su;

function agyAt(scene: ReadScene, at: number): SeenAgy {
  const seen = scene.agys[at];
  if (seen === undefined) {
    throw new Error(`the scene has no agy ${at}`);
  }
  return seen;
}

function resultCount(scene: ReadScene): number {
  return scene.harness.emitted.filter((line) => line.type === "result").length;
}

async function steer(scene: ReadScene, uuid: string, text: string, nth: number): Promise<void> {
  scene.send(uuid, text);
  await waitUntil(() => promptsOf(agyAt(scene, 0).agy).length === nth, `${uuid} given to agy`);
}

test("a message sent while agy thinks, with a command in the background, is shown as taken in at agy's read, not before", async () => {
  const scene = await startReadScene(1, { uuid: "u-1", text: "Start the sleep, then count tilings" });
  const seen = agyAt(scene, 0);
  scene.step({
    kind: "tool_result",
    status: "RUNNING",
    content: `Tool is running as a background task with task id: ${TASK}`,
    backgroundTaskId: TASK,
    backgroundDescription: "sleep 45",
  });
  await steer(scene, "u-2", "What is the count so far?", 2);
  seen.agy.emit(
    updateEnvelope({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Still." } }),
  );
  await scene.quiet();
  const echoesBeforeTheRead = echoesOf(scene);
  const recordsBeforeTheRead = queueRecordsOf(scene);
  scene.read(0, 2);
  await scene.quiet();
  const echoesAtTheRead = echoesOf(scene);
  const recordsAtTheRead = queueRecordsOf(scene);
  seen.agy.emit(
    updateEnvelope({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "131" } }),
  );
  seen.finish(2, END_TURN);
  await waitUntil(() => resultCount(scene) === 1, "the turn's result");
  await scene.end();

  expect(echoesBeforeTheRead).toEqual(["u-1"]);
  expect(recordsBeforeTheRead).toEqual(["enqueue u-2"]);
  expect(echoesAtTheRead).toEqual(["u-1", "u-2"]);
  expect(recordsAtTheRead).toEqual(["enqueue u-2", "dequeue u-2"]);
  expect(shownOf(scene)).toEqual(["echo u-1", "echo u-2", "result u-1 end_turn"]);
});

test("two messages sent during one step are each shown at agy's read of it, in the order sent, never one ahead of the other", async () => {
  const scene = await startReadScene(1, { uuid: "u-1", text: "Count tilings" });
  const seen = agyAt(scene, 0);
  await steer(scene, "u-2", "First aside", 2);
  await steer(scene, "u-3", "Second aside", THIRD);
  scene.read(0, THIRD);
  await scene.quiet();
  const echoesAtTheLaterRead = echoesOf(scene);
  scene.read(0, 2);
  await scene.quiet();
  const echoesAtBothReads = echoesOf(scene);
  seen.finish(THIRD, END_TURN);
  await waitUntil(() => resultCount(scene) === 1, "the turn's result");
  await scene.end();

  expect(echoesAtTheLaterRead).toEqual(["u-1"]);
  expect(echoesAtBothReads).toEqual(["u-1", "u-2", "u-3"]);
  expect(shownOf(scene)).toEqual(["echo u-1", "echo u-2", "echo u-3", "result u-1 end_turn"]);
});

test("a message agy finished its turn on without the bridge seeing its read is shown before the turn's result", async () => {
  const scene = await startReadScene(1, { uuid: "u-1", text: "Count tilings" });
  const seen = agyAt(scene, 0);
  await steer(scene, "u-2", "An aside", 2);
  seen.finish(2, END_TURN);
  await waitUntil(() => resultCount(scene) === 1, "the turn's result");
  await scene.end();

  expect(shownOf(scene)).toEqual(["echo u-1", "echo u-2", "result u-1 end_turn"]);
});

test("a Stop before agy read a message ends the turn without showing it, and the message is the next turn at once, shown at its read", async () => {
  const scene = await startReadScene(1, { uuid: "u-1", text: "Count tilings" });
  const seen = agyAt(scene, 0);
  await steer(scene, "u-2", "An aside", 2);
  await scene.control("stop-1", { subtype: "interrupt" });
  await waitUntil(() => promptsOf(seen.agy).length === THIRD, "the unread message given again");
  await scene.quiet();
  const shownBeforeItsRead = shownOf(scene);
  // `agy` delivers the copy it kept with the next prompt, then reads the new one.
  scene.read(0, 2);
  scene.read(0, THIRD);
  seen.finish(THIRD, END_TURN);
  await waitUntil(() => resultCount(scene) === 2, "the message's own turn's result");
  await scene.end();

  expect(promptTextOf(seen.agy, THIRD)).toContain("An aside");
  expect(shownBeforeItsRead).toEqual(["echo u-1", "result u-1 cancelled"]);
  expect(shownOf(scene)).toEqual(["echo u-1", "result u-1 cancelled", "echo u-2", "result u-2 end_turn"]);
});

test("a Stop before agy read two messages gives the first again, and each is shown once, at its read, in the order sent", async () => {
  const scene = await startReadScene(1, { uuid: "u-1", text: "Count tilings" });
  const seen = agyAt(scene, 0);
  await steer(scene, "u-2", "First aside", 2);
  await steer(scene, "u-3", "Second aside", THIRD);
  await scene.control("stop-1", { subtype: "interrupt" });
  await waitUntil(() => promptsOf(seen.agy).length === FOURTH, "the first unread message given again");
  scene.read(0, 2);
  scene.read(0, THIRD);
  scene.read(0, FOURTH);
  seen.finish(FOURTH, END_TURN);
  await waitUntil(() => resultCount(scene) === 2, "the first message's own turn's result");
  await scene.quiet();
  await scene.end();

  expect(promptsOf(seen.agy)).toHaveLength(FOURTH);
  expect(promptTextOf(seen.agy, FOURTH)).toContain("First aside");
  expect(shownOf(scene)).toEqual([
    "echo u-1",
    "result u-1 cancelled",
    "echo u-2",
    "echo u-3",
    "result u-2 end_turn",
  ]);
});

test("Stop still finds both unread messages when agy answers the last steer before the first", async () => {
  const firstPrompt = Promise.withResolvers<AcpAnswer>();
  const running = Promise.withResolvers<AcpAnswer>();
  const later = Promise.withResolvers<AcpAnswer>();
  const joined = Promise.withResolvers<AcpAnswer>();
  const agy = createSteerableAgy(firstPrompt, (nth) => {
    if (nth === 2) {
      return running.promise;
    }
    if (nth === THIRD) {
      return later.promise;
    }
    return joined.promise;
  });
  const world = await startTurn(agy, { firstPrompt, canSteerTurns: true });
  const { stdin, harness } = world;
  stdin.push({ type: "user", uuid: "u-2", message: { role: "user", content: "First aside" } });
  stdin.push({ type: "user", uuid: "u-3", message: { role: "user", content: "Second aside" } });
  await waitUntil(() => promptsOf(agy).length === THIRD, "both steers");
  // With two concurrent steers agy can release requests one and three, leaving two in flight.
  firstPrompt.resolve(END_TURN);
  await settled(world);
  later.resolve(END_TURN);
  await settled(world);
  agy.emit(
    updateEnvelope({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Still." } }),
  );
  await settled(world);
  const beforeStop = shownOf(world);
  stdin.push(controlLine("stop", { subtype: "interrupt" }));
  await waitUntil(() => findControlReply(harness.emitted, "stop") !== undefined);
  running.resolve(CANCELLED);
  await settled(world);
  const afterStop = shownOf(world);
  agyReads(world, FOURTH);
  joined.resolve(END_TURN);
  await settled(world);
  stdin.end();
  await world.running;

  expect(beforeStop).toEqual(["echo u-1"]);
  expect(afterStop).toEqual(["echo u-1", "result u-1 cancelled"]);
  expect(promptsOf(agy)).toHaveLength(FOURTH);
  expect(promptTextOf(agy, FOURTH)).toMatch(JOINED_ASIDES);
  expect(shownOf(world)).toEqual([
    "echo u-1",
    "result u-1 cancelled",
    "echo u-2",
    "echo u-3",
    "result u-2 end_turn",
  ]);
});

test("agy exiting before it read a message leaves it unshown, and the next agy is given it, shown once, at that agy's read", async () => {
  const scene = await startReadScene(2, { uuid: "u-1", text: "Count tilings" });
  const [first, next] = [agyAt(scene, 0), agyAt(scene, 1)];
  await steer(scene, "u-2", "An aside", 2);
  first.exit();
  await waitUntil(() => promptsOf(next.agy).length === 1, "the unread message given to the next agy");
  await scene.quiet();
  const shownBeforeItsRead = shownOf(scene);
  // The next `agy` resumes the conversation. Whether it reads the copy the one before it kept is not known; here it
  // does, and then the one given again.
  scene.read(1, 1);
  scene.read(1, 1);
  next.finish(1, END_TURN);
  await waitUntil(() => resultCount(scene) === 2, "the message's own turn's result");
  await scene.end();

  expect(promptTextOf(next.agy, 1)).toContain("An aside");
  expect(shownBeforeItsRead).toEqual(["echo u-1", "result u-1 error"]);
  expect(shownOf(scene)).toEqual(["echo u-1", "result u-1 error", "echo u-2", "result u-2 end_turn"]);
});

test("a seatd inbox message steered into the turn is shown as taken in at agy's read, not at the handover", async () => {
  const scene = await startReadScene(1, { uuid: "u-1", text: "Count tilings" });
  const seen = agyAt(scene, 0);
  scene.sendLine({
    uuid: "in-1",
    seatdInbox: true,
    message: { role: "user", content: "A note from the inbox" },
  });
  await waitUntil(() => promptsOf(seen.agy).length === 2, "the inbox message given to agy");
  await scene.quiet();
  const echoesBeforeTheRead = echoesOf(scene);
  scene.read(0, 2);
  await scene.quiet();
  const echoesAtTheRead = echoesOf(scene);
  seen.finish(2, END_TURN);
  await waitUntil(() => resultCount(scene) === 1, "the turn's result");
  await scene.end();

  expect(echoesBeforeTheRead).toEqual(["u-1"]);
  expect(echoesAtTheRead).toEqual(["u-1", "in-1"]);
});
