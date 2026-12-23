import { expect, test } from "bun:test";
import { DONE, DROP, FIRST_DELAY, gaveUp, type Scene, startSession } from "./_acp-backend-drop-scene.ts";
import { assistantTexts, emitPlannerReply, emitText } from "./_acp-end-turn-helpers.ts";
import { controlLine, findControlReply, parsedRecord } from "./_acp-fake.ts";
import { updateOf } from "./_acp-fake-connection.ts";
import { commandHook, fakeHooks, type HookRun, settingsOf } from "./_acp-hooks-scene.ts";
import { CANCELLED, promptsOf, promptTextOf } from "./_acp-steer-read-scene.ts";
import { readStepOf } from "./_acp-steer-scene.ts";
import { waitUntil } from "./_acp-wait.ts";
import { hookTableOf } from "./acp-hook-settings.policy.ts";

/*
 * What stays true around a turn `agy` gave up because its backend dropped a call: what `agy` had said of it, the
 * messages and Stop the person sends meanwhile, and the peer messages it was handed.
 */

const SECOND = "Then run the tests";

/** What `agy` is given after the person's message, in order. */
const NEXT = 2;
const AFTER = 3;
const LAST = 4;

/** What Desktop was shown, in order: each message of `agy`'s, and each of the person's by its uuid. */
function shown(scene: Scene): readonly string[] {
  return scene.harness.emitted.flatMap((line) => {
    if (line.type === "user" && line.isReplay === true) {
      return [`<${String(line.uuid)}>`];
    }
    return assistantTexts([line]);
  });
}

function sendSecond(scene: Scene): void {
  scene.stdin.push({ type: "user", uuid: "second", message: { role: "user", content: SECOND } });
}

/** The person presses Stop, and `agy` ends the turn it works on. */
async function stop(scene: Scene, id: string): Promise<void> {
  scene.stdin.push(controlLine(id, { subtype: "interrupt" }));
  await waitUntil(() => findControlReply(scene.harness.emitted, id) !== undefined);
  await scene.finish(CANCELLED);
}

function prompted(scene: Scene, count: number): Promise<void> {
  return waitUntil(() => promptsOf(scene.agy).length === count);
}

test("what agy said before a drop is a message of its own, and the turn's reply is what it says after", async () => {
  const runs: HookRun[] = [];
  const stopHook = hookTableOf(settingsOf([["Stop", [commandHook("stop-hook")]]]));
  const scene = await startSession({ hooks: fakeHooks(stopHook, { runs, removed: [], answers: {} }) });
  emitText(scene.agy, "I will look at it.");
  await scene.finish(gaveUp());
  await scene.goOn();
  emitText(scene.agy, "Fixed it.");
  await waitUntil(() => JSON.stringify(scene.harness.emitted).includes("Fixed it."));
  emitPlannerReply(scene.wakeup, "Fixed it.");
  await scene.finish(DONE);
  await scene.close();
  expect(assistantTexts(scene.harness.emitted)).toEqual(["I will look at it.", "Fixed it."]);
  const ended = scene.facts.filter((fact) => fact.kind === "turn" && fact.status === "ended");
  expect(ended).toMatchObject([{ opener: "first", outcome: "succeeded", reply: { text: "Fixed it." } }]);
  expect(runs.map((run) => run.payload.last_assistant_message)).toEqual(["Fixed it."]);
});

test("a message agy gave up before it was given is given then, and only once it was is agy asked to go on", async () => {
  const scene = await startSession();
  await scene.finish({ ...gaveUp(), isUngiven: true });
  await scene.goOn();
  await prompted(scene, NEXT);
  await scene.finish(gaveUp());
  await scene.goOn(2 * FIRST_DELAY);
  await prompted(scene, AFTER);
  await scene.reply("Done.");
  await scene.close();
  const given = [1, NEXT, AFTER].map((nth) => promptTextOf(scene.agy, nth));
  expect(given).toEqual([
    "Do this exactly once",
    "Do this exactly once",
    expect.stringContaining("Continue"),
  ]);
  expect(shown(scene)).toEqual(["<first>", "Done."]);
  expect(scene.results().map((line) => [line.user_message_uuid, line.is_error])).toEqual([["first", false]]);
});

test("an inbox message agy gave up before it was given is not told of as unconfirmed, and enters as it is given", async () => {
  const scene = await startSession({ first: { seatdInbox: true } });
  await scene.finish({ ...gaveUp(), isUngiven: true });
  await scene.goOn();
  await scene.reply("Done.");
  await scene.close();
  const removals = scene.harness.transcriptLines
    .map((line) => parsedRecord(line))
    .filter((line) => line?.operation === "remove");
  expect(removals.map((line) => line?.reason)).toEqual(["inbox_entered"]);
});

test("a message given twice, the second time after agy gave up before it had it, is not given a third time", async () => {
  const scene = await startSession();
  scene.wakeup.emit(readStepOf(scene.agy, 1));
  sendSecond(scene);
  scene.stdin.push({ type: "user", uuid: "third", message: { role: "user", content: "Then commit" } });
  await prompted(scene, AFTER);
  await stop(scene, "stop-1");
  await prompted(scene, LAST);
  await scene.finish({ ...gaveUp(), isUngiven: true });
  await scene.goOn();
  await prompted(scene, LAST + 1);
  await stop(scene, "stop-2");
  await waitUntil(() => scene.results().length === AFTER);
  await scene.close();
  expect(scene.results().map((line) => [line.user_message_uuid, line.stop_reason])).toEqual([
    ["first", "cancelled"],
    ["second", "cancelled"],
    ["third", "cancelled"],
  ]);
  expect(promptsOf(scene.agy)).toHaveLength(LAST + 1);
});

test("a message sent during the wait joins the turn as soon as it goes on", async () => {
  const scene = await startSession();
  await scene.finish(gaveUp());
  sendSecond(scene);
  await waitUntil(() => scene.harness.transcriptLines.join("").includes(SECOND));
  await scene.goOn();
  await prompted(scene, AFTER);
  expect(promptTextOf(scene.agy, NEXT)).toContain("Continue");
  expect(promptTextOf(scene.agy, AFTER)).toContain(SECOND);
  await scene.reply("Both done.");
  await scene.close();
  expect(scene.results().map((line) => line.user_message_uuid)).toEqual(["first"]);
});

test("a message agy had not read when it gave the turn up is given once more, as the turn goes on", async () => {
  const scene = await startSession();
  scene.wakeup.emit(readStepOf(scene.agy, 1));
  sendSecond(scene);
  await prompted(scene, NEXT);
  await scene.finish(gaveUp());
  await scene.goOn();
  await prompted(scene, LAST);
  expect(promptTextOf(scene.agy, AFTER)).toContain("Continue");
  expect(promptTextOf(scene.agy, LAST)).toContain(SECOND);
  scene.wakeup.emit(readStepOf(scene.agy, AFTER));
  scene.wakeup.emit(readStepOf(scene.agy, LAST));
  await scene.reply("Both done.");
  await scene.close();
  expect(shown(scene)).toEqual(["<first>", "<second>", "Both done."]);
  expect(scene.results().map((line) => line.is_error)).toEqual([false]);
  expect(promptsOf(scene.agy)).toHaveLength(LAST);
});

test("a message agy had read when it gave the turn up is in the conversation, and is not given again", async () => {
  const scene = await startSession();
  scene.wakeup.emit(readStepOf(scene.agy, 1));
  sendSecond(scene);
  await prompted(scene, NEXT);
  scene.wakeup.emit(readStepOf(scene.agy, NEXT));
  await scene.finish(gaveUp());
  await scene.goOn();
  await scene.reply("Both done.");
  await scene.close();
  expect(shown(scene)).toEqual(["<first>", "<second>", "Both done."]);
  expect(promptsOf(scene.agy)).toHaveLength(AFTER);
});

test("agy's reads of what it was asked to go on with, seen late, are not the read of a message behind them", async () => {
  const scene = await startSession();
  scene.wakeup.emit(readStepOf(scene.agy, 1));
  await scene.finish(gaveUp());
  await scene.goOn();
  await scene.finish(gaveUp());
  sendSecond(scene);
  await waitUntil(() => scene.harness.transcriptLines.join("").includes(SECOND));
  await scene.goOn(2 * FIRST_DELAY);
  await prompted(scene, LAST);
  scene.wakeup.emit(readStepOf(scene.agy, NEXT));
  scene.wakeup.emit(readStepOf(scene.agy, AFTER));
  emitText(scene.agy, "Fixed it.");
  await waitUntil(() => JSON.stringify(scene.harness.emitted).includes("Fixed it."));
  scene.wakeup.emit(readStepOf(scene.agy, LAST));
  await scene.reply("The tests pass.");
  await scene.close();
  expect(shown(scene)).toEqual(["<first>", "Fixed it.", "<second>", "The tests pass."]);
});

test("work agy finishes as Stop is pressed is a finished turn, after a drop as in any other", async () => {
  const scene = await startSession();
  await scene.finish(gaveUp());
  await scene.goOn();
  scene.stdin.push(controlLine("stop", { subtype: "interrupt" }));
  await waitUntil(() => findControlReply(scene.harness.emitted, "stop") !== undefined);
  await scene.reply("Already done.");
  await scene.close();
  expect(scene.results()[0]?.is_error).toBe(false);
  expect(assistantTexts(scene.harness.emitted)).toEqual(["Already done."]);
});

test.each(["signal", "forced"] as const)("no retry outlives the session (%s end)", async (end) => {
  const scene = await startSession();
  await scene.finish(gaveUp());
  scene.ends[end]();
  await waitUntil(() => scene.clock.pending() === 0);
  await scene.close();
  expect(promptsOf(scene.agy)).toHaveLength(1);
});

test("a session that ends during the wait leaves in its transcript why its last turn stopped", async () => {
  const scene = await startSession();
  await scene.finish(gaveUp());
  scene.ends.signal();
  await scene.close();
  expect(assistantTexts(scene.harness.emitted)).toEqual([DROP]);
  expect(scene.harness.transcriptLines.filter((line) => line.includes(DROP))).toHaveLength(1);
});

const UNANSWERED = "Unanswered messages";
const PEER_WORDS = "the cache is stale";
const OWED = [
  { type: "user", uuid: "prior-u1", message: { role: "user", content: "We are debugging." } },
  {
    type: "queue-operation",
    operation: "enqueue",
    commandUuid: "p-1",
    content: PEER_WORDS,
    origin: { kind: "peer", from: "builder" },
  },
  { type: "queue-operation", operation: "dequeue", commandUuid: "p-1" },
].map((line) => JSON.stringify(line));

/** The first message, with what came before it. */
function handedTo(scene: Scene): string {
  return JSON.stringify(promptsOf(scene.agy)[0]);
}

test("a peer message handed to a turn that fails on a drop is read, and still unanswered", async () => {
  const argv = ["--resume=claude-sess-99"];
  const failed = await startSession({ argv, existingTranscript: OWED.join("\n") });
  expect(handedTo(failed)).toContain(UNANSWERED);
  failed.wakeup.emit(readStepOf(failed.agy, 1));
  // A call still open after the wait can not be repeated, so the turn ends there.
  failed.agy.emit(updateOf({ sessionUpdate: "tool_call", toolCallId: "open", title: "run_command" }));
  await waitUntil(() => JSON.stringify(failed.harness.emitted).includes("tool_use"));
  await failed.finish(gaveUp());
  failed.clock.advance(FIRST_DELAY);
  await waitUntil(() => failed.results().length === 1);
  await failed.close();
  expect(failed.results()[0]?.is_error).toBe(true);

  const existingTranscript = [...OWED, ...failed.harness.transcriptLines].join("\n");
  const next = await startSession({ argv, existingTranscript });
  expect(handedTo(next)).toContain(UNANSWERED);
  await next.reply("Cleared it.");
  await next.close();

  // The conversation it was handed to holds it, and is not handed it again.
  const same = await startSession({ argv, existingTranscript, takenBack: failed.harness.sessionMappings });
  expect(handedTo(same)).not.toContain(PEER_WORDS);
  await same.reply("Cleared it.");
  await same.close();
});
