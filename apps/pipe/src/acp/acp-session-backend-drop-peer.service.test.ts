import { expect, test } from "bun:test";
import { DONE, FIRST_DELAY, gaveUp, type Scene, startSession } from "./_acp-backend-drop-scene.ts";
import { emitText } from "./_acp-end-turn-helpers.ts";
import { updateOf } from "./_acp-fake-connection.ts";
import { promptsOf } from "./_acp-steer-read-scene.ts";
import { readStepOf } from "./_acp-steer-scene.ts";
import { waitUntil } from "./_acp-wait.ts";

/*
 * The peer messages handed to a turn whose call `agy`'s backend dropped: they are answered by the reply the turn ends
 * with once it went on, and still wait for one when it says no more or fails.
 */

const SECOND = "Then run the tests";
/** The message sent during the wait goes after the turn's own and what `agy` is asked to go on with. */
const THIRD_PROMPT = 3;
const RESUME_ARGV: readonly string[] = ["--resume=claude-sess-99"];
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

/** What the next session is handed, on what this one's transcript holds. */
async function handedNext(scene: Scene): Promise<string> {
  const existingTranscript = [...OWED, ...scene.harness.transcriptLines].join("\n");
  const next = await startSession({ argv: RESUME_ARGV, existingTranscript });
  await next.reply("Yes?");
  await next.close();
  return handedTo(next);
}

test("a peer message handed to a turn that goes on past a drop is answered by the reply it ends with", async () => {
  const dropped = await startSession({ argv: RESUME_ARGV, existingTranscript: OWED.join("\n") });
  await dropped.finish(gaveUp());
  await dropped.goOn();
  await dropped.reply("Cleared it.");
  await dropped.close();
  expect(handedTo(dropped)).toContain(UNANSWERED);
  expect(await handedNext(dropped)).not.toContain(UNANSWERED);
});

async function silentAfterwards(scene: Scene): Promise<void> {
  await scene.goOn();
  await scene.finish(DONE);
}

/** A message sent during the wait joins the turn as it goes on, and `agy` reads it and fails. */
async function failedOnFollowUp(scene: Scene): Promise<void> {
  scene.stdin.push({ type: "user", uuid: "second", message: { role: "user", content: SECOND } });
  await waitUntil(() => scene.harness.transcriptLines.join("").includes(SECOND));
  await scene.goOn();
  await waitUntil(() => promptsOf(scene.agy).length === THIRD_PROMPT);
  scene.wakeup.emit(readStepOf(scene.agy, THIRD_PROMPT));
  emitText(scene.agy, "Let me go on.");
  await waitUntil(() => JSON.stringify(scene.harness.emitted).includes("Let me go on."));
  await scene.finish({ kind: "refused", message: "Internal error" });
}

test.each([
  { what: "says no more", end: silentAfterwards },
  { what: "goes on with a message agy fails", end: failedOnFollowUp },
])("a peer message is still unanswered when its turn $what after a drop", async ({ end }) => {
  const dropped = await startSession({ argv: RESUME_ARGV, existingTranscript: OWED.join("\n") });
  emitText(dropped.agy, "I will look at it.");
  await dropped.finish(gaveUp());
  await end(dropped);
  await dropped.close();
  expect(await handedNext(dropped)).toContain(UNANSWERED);
});

test("a peer message handed to a turn that fails on a drop is agy's, and still unanswered", async () => {
  const argv = RESUME_ARGV;
  const failed = await startSession({ argv, existingTranscript: OWED.join("\n") });
  expect(handedTo(failed)).toContain(UNANSWERED);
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
