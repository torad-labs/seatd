import { expect, test } from "bun:test";
import { BARE_DONE, DONE, DROP, FIRST_DELAY, type Scene, startSession } from "./_acp-backend-drop-scene.ts";
import { assistantTexts, emitPlannerReply, emitText } from "./_acp-end-turn-helpers.ts";
import { controlLine, findControlReply, updateEnvelope } from "./_acp-fake.ts";
import { commandHook, fakeHooks, type HookRun, settingsOf } from "./_acp-hooks-scene.ts";
import { promptsOf, promptTextOf } from "./_acp-steer-read-scene.ts";
import { readStepOf } from "./_acp-steer-scene.ts";
import { waitUntil } from "./_acp-wait.ts";
import { hookTableOf } from "./acp-hook-settings.policy.ts";

/*
 * What stays true around a turn whose reply the backend dropped: what `agy` had said of it, its background work, the
 * messages and Stop the person sends while it waits, and the peer messages it was handed.
 */

/** The wait ends and `agy` is asked to go on. */
async function goOn(scene: Scene): Promise<void> {
  const before = scene.answers.length;
  scene.clock.advance(FIRST_DELAY);
  await waitUntil(() => scene.answers.length > before);
}

test("what agy said before a drop is a message of its own, and the turn's reply is what it says after", async () => {
  const runs: HookRun[] = [];
  const stopHook = hookTableOf(settingsOf([["Stop", [commandHook("stop-hook")]]]));
  const scene = await startSession({ hooks: fakeHooks(stopHook, { runs, removed: [], answers: {} }) });
  emitText(scene.agy, "I will look at it.");
  await scene.finish(DROP);
  await goOn(scene);
  emitText(scene.agy, "Fixed it.");
  await waitUntil(() => JSON.stringify(scene.harness.emitted).includes("Fixed it."));
  emitPlannerReply(scene.wakeup, "Fixed it.");
  scene.answers.at(-1)?.resolve(DONE);
  await scene.close();
  expect(assistantTexts(scene.harness.emitted)).toEqual(["I will look at it.", "Fixed it."]);
  const ended = scene.facts.filter((fact) => fact.kind === "turn" && fact.status === "ended");
  expect(ended).toMatchObject([{ opener: "first", outcome: "succeeded", reply: { text: "Fixed it." } }]);
  expect(runs.map((run) => run.payload.last_assistant_message)).toEqual(["Fixed it."]);
});

test("a background command's output during the wait does not end the retry as a finished turn", async () => {
  const scene = await startSession();
  const progress = { sessionUpdate: "tool_call_update", toolCallId: "server" };
  scene.agy.emit(
    updateEnvelope({
      sessionUpdate: "tool_call",
      toolCallId: "server",
      title: "run_command",
      kind: "execute",
    }),
  );
  scene.agy.emit(updateEnvelope({ ...progress, status: "completed" }));
  await waitUntil(() => JSON.stringify(scene.harness.emitted).includes("tool_result"));
  await scene.finish(DROP);
  scene.agy.emit(updateEnvelope({ ...progress, status: "completed" }));
  await goOn(scene);
  expect(scene.results()).toEqual([]);
  await scene.finish("The server is up.");
  await scene.close();
  expect(scene.results()).toHaveLength(1);
  expect(scene.results()[0]?.is_error).toBe(false);
  expect(assistantTexts(scene.harness.emitted).join("")).not.toContain("NOT_FOUND");
});

test("a message sent during the wait joins the turn as soon as it goes on", async () => {
  const scene = await startSession();
  await scene.finish(DROP);
  scene.stdin.push({
    type: "user",
    uuid: "second",
    message: { role: "user", content: "Then run the tests" },
  });
  await waitUntil(() => scene.harness.transcriptLines.join("").includes("Then run the tests"));
  await goOn(scene);
  await waitUntil(() => scene.answers.length > 2);
  const [, goingOn, steered] = scene.answers.map((_, index) => promptTextOf(scene.agy, index + 1));
  expect(goingOn).toContain("Continue");
  expect(steered).toContain("Then run the tests");
  scene.answers[1]?.resolve(DONE);
  await scene.finish("Both done.");
  await scene.close();
  expect(scene.results().map((line) => line.user_message_uuid)).toEqual(["first"]);
});

test("Stop during the wait is answered at once, though the dropped reply's finish named no usage", async () => {
  const scene = await startSession();
  await scene.finish(DROP, BARE_DONE);
  scene.stdin.push(controlLine("stop", { subtype: "interrupt" }));
  await waitUntil(() => scene.results().length === 1);
  expect(scene.results()[0]?.stop_reason).toBe("cancelled");
  expect(scene.clock.pending()).toBe(0);
  await scene.close();
});

test("work agy finishes as Stop is pressed is a finished turn, after a drop as in any other", async () => {
  const scene = await startSession();
  await scene.finish(DROP);
  await goOn(scene);
  scene.stdin.push(controlLine("stop", { subtype: "interrupt" }));
  await waitUntil(() => findControlReply(scene.harness.emitted, "stop") !== undefined);
  await scene.finish("Already done.");
  await scene.close();
  expect(scene.results()[0]?.is_error).toBe(false);
  expect(assistantTexts(scene.harness.emitted)).toEqual(["Already done."]);
});

test.each(["signal", "forced"] as const)("no retry outlives the session (%s end)", async (end) => {
  const scene = await startSession();
  await scene.finish(DROP);
  scene.ends[end]();
  await waitUntil(() => scene.clock.pending() === 0);
  await scene.close();
  expect(promptsOf(scene.agy)).toHaveLength(1);
});

test("a session that ends during the wait leaves in its transcript why its last turn stopped", async () => {
  const scene = await startSession();
  await scene.finish(DROP);
  scene.ends.signal();
  await scene.close();
  expect(assistantTexts(scene.harness.emitted)).toEqual([DROP]);
  expect(scene.harness.transcriptLines.filter((line) => line.includes("NOT_FOUND"))).toHaveLength(1);
});

const INTERNAL_ERROR = -32_603;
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

test("a peer message handed to a turn that goes on past a drop is answered by the reply it ends with", async () => {
  const argv = ["--resume=claude-sess-99"];
  const dropped = await startSession({ argv, existingTranscript: OWED.join("\n") });
  await dropped.finish(DROP);
  await goOn(dropped);
  await dropped.finish("Cleared it.");
  await dropped.close();
  expect(promptTextOf(dropped.agy, 1)).toContain(UNANSWERED);

  const existingTranscript = [...OWED, ...dropped.harness.transcriptLines].join("\n");
  const next = await startSession({ argv, existingTranscript });
  await next.finish("Yes?");
  await next.close();
  expect(promptTextOf(next.agy, 1)).not.toContain(UNANSWERED);
});

/** A message sent during the wait takes the turn over as it goes on, and `agy` reads it and fails it. */
async function failedOnFollowUp(scene: Scene): Promise<void> {
  scene.stdin.push({ type: "user", uuid: "second", message: { role: "user", content: "And lint" } });
  await waitUntil(() => scene.harness.transcriptLines.join("").includes("And lint"));
  await goOn(scene);
  await waitUntil(() => scene.answers.length > 2);
  scene.wakeup.emit(readStepOf(scene.agy, scene.answers.length));
  emitText(scene.agy, "Let me go on.");
  await waitUntil(() => JSON.stringify(scene.harness.emitted).includes("Let me go on."));
  // Every answer of `agy`'s is its own: this one is not the finish of the prompt its backend dropped.
  scene.answers[1]?.resolve({ ...DONE });
  scene.answers[2]?.resolve({ kind: "refused", code: INTERNAL_ERROR, message: "Internal error" });
}

async function silentAfterwards(scene: Scene): Promise<void> {
  await goOn(scene);
  scene.answers.at(-1)?.resolve(DONE);
}

test.each([
  { what: "says no more", end: silentAfterwards },
  { what: "goes on with a message agy fails", end: failedOnFollowUp },
])("a peer message is still unanswered when its turn $what after a drop", async ({ end }) => {
  const argv = ["--resume=claude-sess-99"];
  const dropped = await startSession({ argv, existingTranscript: OWED.join("\n") });
  emitText(dropped.agy, "I will look at it.");
  await dropped.finish(DROP);
  await end(dropped);
  await waitUntil(() => dropped.results().length > 0);
  await dropped.close();

  const existingTranscript = [...OWED, ...dropped.harness.transcriptLines].join("\n");
  const next = await startSession({ argv, existingTranscript });
  await next.finish("Cleared it.");
  await next.close();
  expect(promptTextOf(next.agy, 1)).toContain(UNANSWERED);
});

test("a peer message handed to a turn that fails on a drop is read, and still unanswered", async () => {
  const argv = ["--resume=claude-sess-99"];
  const failed = await startSession({ argv, existingTranscript: OWED.join("\n") });
  expect(promptTextOf(failed.agy, 1)).toContain(UNANSWERED);
  // A call still open after the wait can not be repeated, so the turn ends there.
  failed.agy.emit(updateEnvelope({ sessionUpdate: "tool_call", toolCallId: "open", title: "run_command" }));
  await waitUntil(() => JSON.stringify(failed.harness.emitted).includes("tool_use"));
  await failed.finish(DROP);
  failed.clock.advance(FIRST_DELAY);
  await waitUntil(() => failed.results().length === 1);
  await failed.close();
  expect(failed.results()[0]?.is_error).toBe(true);

  const existingTranscript = [...OWED, ...failed.harness.transcriptLines].join("\n");
  const next = await startSession({ argv, existingTranscript });
  expect(promptTextOf(next.agy, 1)).toContain(UNANSWERED);
  await next.finish("Cleared it.");
  await next.close();

  // The conversation it was handed to holds it, and is not handed it again.
  const same = await startSession({
    argv,
    existingTranscript,
    takenBack: failed.harness.sessionMappings,
  });
  expect(promptTextOf(same.agy, 1)).not.toContain(PEER_WORDS);
  await same.finish("Cleared it.");
  await same.close();
});
