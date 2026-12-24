import { expect, test } from "bun:test";
import type { FakeAgy } from "./_acp-fake-connection.ts";
import { startReadScene } from "./_acp-steer-read-scene.ts";
import {
  agyReads,
  countOf,
  createSteerableAgy,
  isReplayOf,
  PEER_ORIGIN,
  promptCalls,
  readStepOf,
  type SteerWorld,
  startTurn,
  UNSTEERED_WAIT_MS,
} from "./_acp-steer-scene.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { AgentAnswer, JsonRecord } from "./acp.types.ts";

/*
 * A peer message steered into a running turn that then ends badly: `agy` fails it, is stopped, or is lost. Its sender
 * was already told `delivered`, and `agy` lets go of what it had not read, so the message goes back to the queue, in
 * its place, and is given again. One `agy`'s transcript shows it read, before the turn's end or as it ends, is not:
 * a second time would make `agy` act twice.
 */

const END: AgentAnswer = { kind: "result", result: { stopReason: "end_turn" } };
const FAILED: AgentAnswer = { kind: "refused", message: "Internal error" };
const LOST: AgentAnswer = { kind: "ended" };
const SECOND = 2;
const THIRD = 3;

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

function peerLine(uuid: string, content: string): JsonRecord {
  return { type: "user", uuid, origin: PEER_ORIGIN, message: { role: "user", content } };
}

function pushPeer(world: SteerWorld, uuid: string, content: string): void {
  world.stdin.push(peerLine(uuid, content));
}

/** A turn is running, and a peer message was given to `agy` in it. */
async function peerSteer(): Promise<{
  readonly world: SteerWorld;
  readonly firstPrompt: PromiseWithResolvers<AgentAnswer>;
}> {
  const firstPrompt = Promise.withResolvers<AgentAnswer>();
  const agy = createSteerableAgy(firstPrompt, () => END);
  const world = await startTurn(agy, { firstPrompt });
  pushPeer(world, "t-1", "First peer");
  await waitUntil(() => promptCalls(agy).length === SECOND);
  return { world, firstPrompt };
}

/** The turn has its result, and anything that went back to the queue has had the time to run. */
async function closeAfterTheTurn(world: SteerWorld): Promise<void> {
  await waitUntil(() => countOf(world.harness.emitted, (line) => line.type === "result") >= 1);
  await Bun.sleep(UNSTEERED_WAIT_MS);
  world.stdin.end();
  await world.running;
}

test("a peer message agy read, in a step the bridge had looked at or not, is given once when its turn fails or agy is lost", async () => {
  const unseen = (world: SteerWorld): void => world.wakeup.write(readStepOf(world.agy, SECOND));
  const seen = (world: SteerWorld): void => agyReads(world, SECOND);
  for (const [label, reads, end] of [
    ["failed, the read not yet looked at", unseen, FAILED],
    ["lost, the read looked at", seen, LOST],
  ] as const) {
    const { world, firstPrompt } = await peerSteer();
    reads(world);
    firstPrompt.resolve(end);
    await closeAfterTheTurn(world);

    expect(timesGiven(world.agy, "First peer"), label).toBe(1);
    expect(failedTurns(world), label).toBe(1);
    expect(countOf(world.harness.emitted, isReplayOf("t-1")), label).toBe(1);
  }
});

test("of two peer messages in a turn that fails, only the one agy had not read is given again", async () => {
  const { world, firstPrompt } = await peerSteer();
  agyReads(world, SECOND);
  pushPeer(world, "t-2", "Second peer");
  await waitUntil(() => promptCalls(world.agy).length === THIRD);
  firstPrompt.resolve(FAILED);
  await closeAfterTheTurn(world);

  expect(givenInOrder(world.agy)).toEqual(["First peer", "Second peer", "Second peer"]);
  expect(failedTurns(world)).toBe(1);
  expect(countOf(world.harness.emitted, isReplayOf("t-1"))).toBe(1);
  expect(countOf(world.harness.emitted, isReplayOf("t-2"))).toBe(1);
});

test("a peer message agy had not read when the person pressed Stop is given again", async () => {
  const scene = await startReadScene(1, { uuid: "u-1", text: "Count tilings" });
  const [seen] = scene.agys;
  scene.sendLine(peerLine("t-1", "First peer"));
  await scene.quiet();
  await scene.control("stop-1", { subtype: "interrupt" });
  await scene.quiet();
  const given = scene.agys.map(({ agy }) => timesGiven(agy, "First peer"));
  seen?.finish(THIRD, END);
  await scene.quiet();
  await scene.end();

  expect(given).toEqual([SECOND]);
});

test("a peer message agy had not read when it exited is given to the next agy", async () => {
  const scene = await startReadScene(SECOND, { uuid: "u-1", text: "Count tilings" });
  const [first, next] = scene.agys;
  scene.sendLine(peerLine("t-1", "First peer"));
  await scene.quiet();
  first?.exit();
  await scene.quiet();
  scene.sendLine({ uuid: "u-2", message: { role: "user", content: "Go on" } });
  await scene.quiet();
  const given = scene.agys.map(({ agy }) => timesGiven(agy, "First peer"));
  next?.finish(1, END);
  await scene.quiet();
  next?.finish(SECOND, END);
  await scene.quiet();
  await scene.end();

  expect(given).toEqual([1, 1]);
});

test("a peer message a failed turn left unread is still run when Desktop closes its input as the turn ends", async () => {
  const { world, firstPrompt } = await peerSteer();
  firstPrompt.resolve(FAILED);
  world.stdin.end();
  await world.running;

  expect(timesGiven(world.agy, "First peer")).toBe(SECOND);
  expect(countOf(world.harness.emitted, (line) => line.type === "result")).toBe(SECOND);
});

test("a peer message a failed turn left unread is given again ahead of one waiting for the turn to end, and shown only once", async () => {
  const { world, firstPrompt } = await peerSteer();
  world.stdin.push({ ...peerLine("t-2", "Second peer"), priority: "later" });
  await Bun.sleep(UNSTEERED_WAIT_MS);
  firstPrompt.resolve(FAILED);
  await waitUntil(() => timesGiven(world.agy, "Second peer") === 1, "the second message given to agy");
  world.stdin.end();
  await world.running;

  expect(givenInOrder(world.agy)).toEqual(["First peer", "First peer", "Second peer"]);
  expect(failedTurns(world)).toBe(1);
  expect(countOf(world.harness.emitted, isReplayOf("t-1"))).toBe(1);
});
