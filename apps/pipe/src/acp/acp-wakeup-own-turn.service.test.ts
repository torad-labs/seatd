import { expect, test } from "bun:test";
import {
  agyStreams,
  agyWrites,
  BLOCKED,
  END_TURN,
  endSession,
  LONG_RETRY_WAIT_MS,
  messagesOf,
  PAST_A_REPLYS_WAITS_MS,
  PAST_THE_LONG_WAIT_MS,
  replyStep,
  resultsOf,
  SHORT_RETRY_WAIT_MS,
  STOOD,
  startWaitingToSend,
  startWorld,
  stepsOf,
  TRIES_AGAIN,
  toolStep,
} from "./_acp-discard-scene.ts";
import { agyAtWork, FIRST_READERS } from "./_acp-driver-tells.ts";
import { controlLine } from "./_acp-fake.ts";
import {
  agyReads,
  backgroundTheSuite,
  promptCalls,
  type SteerWorld,
  sessionStates,
  wasDrawn,
} from "./_acp-steer-scene.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { JsonRecord } from "./acp.types.ts";
import { arrayField, isJsonRecord, recordField, wireObject } from "./acp-json.policy.ts";

/*
 * A turn `agy` begins on its own: a background command of its finished, or a schedule fired, and `agy` writes the
 * message that wakes it to its transcript. That step begins the turn: in `agy`'s own transcripts nearly every such
 * step read while the session rests is followed by `agy`'s answer, often within the same second. So the session says
 * working from that step until `agy`'s reply ends the turn, however short the turn and however late `agy` first
 * speaks. `agy` does not always answer (one wake on December 3 was followed by 77 minutes of nothing), so a turn
 * the wake began ends once `agy` stays silent past the wait it is given to try again.
 */

const WAKE_STEP = 151;
const REPLY_STEP = 152;
/** A pause that outlasts the short wait the scene gives `agy` to answer. */
const PAST_THE_SHORT_WAIT_MS: number = SHORT_RETRY_WAIT_MS + PAST_A_REPLYS_WAITS_MS;
/** Longer than the quiet that settles a streamed reply, so a turn that is still open has stayed open past it. */
const SECONDS_LATER_MS: number = PAST_A_REPLYS_WAITS_MS;
const WOKE = "woke: WOKE-FOUR";
const WOKE_REPLY = replyStep(REPLY_STEP, "DONE", [["content", WOKE]]);
const OWN_TURN: readonly string[] = ["running", "idle", "running"];
const OWN_TURN_ENDED: readonly string[] = [...OWN_TURN, "idle"];

/** The step that woke `agy` on December 3, 2026: its background command finished. */
function wake(stepIndex: number): JsonRecord {
  return wireObject([
    ["step_index", stepIndex],
    ["source", "SYSTEM"],
    ["type", "SYSTEM_MESSAGE"],
    ["status", "DONE"],
    [
      "content",
      "The following is a <SYSTEM_MESSAGE> not actually sent by the user.\n\n<SYSTEM_MESSAGE>\n[Message] " +
        "timestamp=2026-12-03T23:36:49Z sender=agy-sess-1/task-149 priority=MESSAGE_PRIORITY_HIGH " +
        'content=Task id "agy-sess-1/task-149" finished with result:\nCommand exited with code 0.\n\n' +
        "Command output:\nWOKE-FOUR\r\n</SYSTEM_MESSAGE>",
    ],
  ]);
}

function recordSaysBusy(world: SteerWorld): boolean | undefined {
  return world.harness.records.at(-1)?.isBusy;
}

/** A session at rest after the person's first turn, which gives `agy` the wait it is given to try again. */
async function startAtRest(retryWaitMs?: number): Promise<SteerWorld> {
  const world = await startWorld(retryWaitMs);
  world.firstPrompt.resolve(END_TURN);
  await waitUntil(() => resultsOf(world).length === 1);
  await waitUntil(() => recordSaysBusy(world) === false);
  return world;
}

/** The cards Desktop was shown for calls. */
function cardsOf(world: SteerWorld): readonly JsonRecord[] {
  return world.harness.emitted
    .filter((line) => line.type === "assistant")
    .flatMap((line) => arrayField(recordField(line, "message"), "content"))
    .filter(isJsonRecord)
    .filter((block) => block.type === "tool_use");
}

/** `agy` writes the wake. True when Desktop and the session record say working at once, before `agy` says anything. */
async function agyWakes(world: SteerWorld): Promise<boolean> {
  agyWrites(world, [wake(WAKE_STEP)]);
  await Bun.sleep(0);
  return sessionStates(world).join() === OWN_TURN.join() && recordSaysBusy(world) === true;
}

test("a turn agy begins on its own says working from the step that wakes it, before agy says anything", async () => {
  const world = await startAtRest();
  expect(await agyWakes(world)).toBe(true);

  await agyStreams(world, "agent_message_chunk", WOKE);
  agyWrites(world, [WOKE_REPLY]);
  await waitUntil(() => sessionStates(world).at(-1) === "idle");
  await endSession(world);
  expect(sessionStates(world)).toEqual(OWN_TURN_ENDED);
  expect(resultsOf(world)).toHaveLength(2);
});

test.each(FIRST_READERS)(
  "a turn agy begins and answers within a moment is drawn once, as one turn, when the %s reads the reply first",
  async (first) => {
    const world = await startAtRest();

    await agyAtWork(world, first)(...stepsOf(wake(WAKE_STEP), WOKE_REPLY));
    await waitUntil(() => sessionStates(world).at(-1) === "idle");
    await endSession(world);
    expect(sessionStates(world)).toEqual(OWN_TURN_ENDED);
    expect(messagesOf(world).filter((text) => text === WOKE)).toHaveLength(1);
    expect(resultsOf(world)).toHaveLength(2);
  },
);

test("a turn agy begins stays working while agy is silent for seconds, and its first words do not start another", async () => {
  const world = await startAtRest();
  expect(await agyWakes(world)).toBe(true);

  await Bun.sleep(SECONDS_LATER_MS);
  expect(sessionStates(world)).toEqual(OWN_TURN);
  await agyStreams(world, "agent_thought_chunk", "The command finished; reading it.");
  await agyStreams(world, "agent_message_chunk", WOKE);
  expect(sessionStates(world)).toEqual(OWN_TURN);

  agyWrites(world, [WOKE_REPLY]);
  await waitUntil(() => sessionStates(world).at(-1) === "idle");
  await endSession(world);
  expect(sessionStates(world)).toEqual(OWN_TURN_ENDED);
  expect(resultsOf(world)).toHaveLength(2);
});

test.each(FIRST_READERS)(
  "a turn agy begins and works through, a tool and then a reply, is one turn with one card when the %s reads first",
  async (first) => {
    const world = await startAtRest();
    const works = agyAtWork(world, first);
    await works(...stepsOf(wake(WAKE_STEP), toolStep(REPLY_STEP)));
    await Bun.sleep(SECONDS_LATER_MS);
    expect(sessionStates(world)).toEqual(OWN_TURN);
    await works(...stepsOf(replyStep(REPLY_STEP + 2, "DONE", [["content", STOOD]])));
    await waitUntil(() => sessionStates(world).at(-1) === "idle");
    await endSession(world);
    expect(sessionStates(world)).toEqual(OWN_TURN_ENDED);
    expect(cardsOf(world)).toHaveLength(1);
    expect(messagesOf(world).filter((text) => text === STOOD)).toHaveLength(1);
  },
);

test.each([
  ["writes nothing more", []],
  ["throws its attempt away and writes nothing more", [BLOCKED]],
  ["throws its attempt away, says it tries again and gives up", [BLOCKED, TRIES_AGAIN]],
])("a wake after which agy %s ends its turn, and the session rests", async (_how, records) => {
  const world = await startAtRest(SHORT_RETRY_WAIT_MS);
  expect(await agyWakes(world)).toBe(true);

  agyWrites(world, records);
  await waitUntil(() => sessionStates(world).at(-1) === "idle");
  await waitUntil(() => recordSaysBusy(world) === false);
  await endSession(world);
  expect(sessionStates(world)).toEqual(OWN_TURN_ENDED);
});

test("a wake agy never answers draws no turn: Desktop is given no reply and no turn's result for it", async () => {
  const world = await startAtRest(SHORT_RETRY_WAIT_MS);
  expect(await agyWakes(world)).toBe(true);

  await waitUntil(() => sessionStates(world).at(-1) === "idle");
  await endSession(world);
  expect(sessionStates(world)).toEqual(OWN_TURN_ENDED);
  expect(resultsOf(world)).toHaveLength(1);
});

test("a wake whose first attempt agy throws away stays one turn through the reply that stood", async () => {
  const world = await startAtRest(SHORT_RETRY_WAIT_MS);
  expect(await agyWakes(world)).toBe(true);

  const works = agyAtWork(world, "session");
  await works(...stepsOf(BLOCKED, TRIES_AGAIN));
  await Bun.sleep(SHORT_RETRY_WAIT_MS / 2);
  await works(...stepsOf(replyStep(REPLY_STEP + 2, "DONE", [["content", STOOD]])));
  await waitUntil(() => sessionStates(world).at(-1) === "idle");
  await Bun.sleep(PAST_THE_SHORT_WAIT_MS);
  await endSession(world);
  expect(sessionStates(world)).toEqual(OWN_TURN_ENDED);
  expect(wasDrawn(world, STOOD.replaceAll("\n", "\\n"))).toBe(true);
});

test("a message from the person takes over from the turn the wake began, and the session rests once it is answered", async () => {
  const world = await startAtRest(SHORT_RETRY_WAIT_MS);
  expect(await agyWakes(world)).toBe(true);
  const recordsBeforeMessage = world.harness.records.length;

  world.stdin.push({ type: "user", uuid: "u-2", message: { role: "user", content: "How did it go?" } });
  await waitUntil(() => resultsOf(world).length === 2);
  await waitUntil(() => sessionStates(world).at(-1) === "idle");
  // From the wake until the person's answer is in, the record never says the session rests.
  const untilAnswered = world.harness.records.slice(recordsBeforeMessage).map((record) => record.isBusy);
  expect(untilAnswered.slice(0, untilAnswered.indexOf(false))).not.toHaveLength(0);
  expect(untilAnswered.slice(untilAnswered.indexOf(false))).not.toContain(true);
  await Bun.sleep(PAST_THE_SHORT_WAIT_MS);
  expect(sessionStates(world).at(-1)).toBe("idle");
  expect(recordSaysBusy(world)).toBe(false);
  expect(resultsOf(world)).toHaveLength(2);
  await endSession(world);
});

test("a wake read while the person's turn runs begins no turn of its own, and leaves nothing working after it", async () => {
  const world = await startWorld(SHORT_RETRY_WAIT_MS);
  agyWrites(world, [wake(WAKE_STEP)]);
  await Bun.sleep(0);
  expect(sessionStates(world)).toEqual(["running"]);

  world.firstPrompt.resolve(END_TURN);
  await waitUntil(() => sessionStates(world).at(-1) === "idle");
  await Bun.sleep(PAST_THE_SHORT_WAIT_MS);
  expect(sessionStates(world)).toEqual(["running", "idle"]);
  expect(resultsOf(world)).toHaveLength(1);
  expect(recordSaysBusy(world)).toBe(false);
  await endSession(world);
});

/*
 * A message that names a skill waits a moment for `agy`'s list of skills before it is sent, as the first message
 * after a resume does; a task from before the resume often reports in that moment. The wake begins `agy`'s own turn
 * as any wake does, and the person's turn takes over from it when their message is sent, as it does from any turn
 * `agy` began on its own: nothing of the wake's turn is left working, and it does not end the person's turn.
 */

test("a wake read while the person's message waits to be sent leaves the session resting after their turn", async () => {
  // The wait for agy to answer outlasts the test: only the person's turn taking over can end the wake's turn here.
  const world = await startWaitingToSend(PAST_THE_LONG_WAIT_MS * PAST_THE_LONG_WAIT_MS);
  agyWrites(world, [wake(WAKE_STEP)]);

  world.saveMessage();
  await waitUntil(() => promptCalls(world.agy).length === 1);
  agyReads(world, 1);
  world.firstPrompt.resolve(END_TURN);
  await waitUntil(() => resultsOf(world).length === 1);
  await Bun.sleep(PAST_A_REPLYS_WAITS_MS);
  expect(sessionStates(world).at(-1)).toBe("idle");
  expect(recordSaysBusy(world)).toBe(false);
  expect(resultsOf(world)).toHaveLength(1);
  await endSession(world);
});

test("a wake read while the person's message waits to be sent does not end their turn while agy works on it", async () => {
  const world = await startWaitingToSend(LONG_RETRY_WAIT_MS);
  agyWrites(world, [wake(WAKE_STEP)]);

  // agy reads the message and works on it without a word for longer than the wait.
  world.saveMessage();
  await waitUntil(() => promptCalls(world.agy).length === 1);
  agyReads(world, 1);
  await Bun.sleep(PAST_THE_LONG_WAIT_MS);
  expect(resultsOf(world)).toHaveLength(0);
  expect(sessionStates(world).at(-1)).toBe("running");
  expect(recordSaysBusy(world)).toBe(true);
  await endSession(world);
});

test("a wake read while agy streams a turn of its own leaves that turn to end at its reply's quiet", async () => {
  // The scene's wait for agy to answer is far longer than the test: a turn left to it would never end here.
  const world = await startAtRest(PAST_THE_LONG_WAIT_MS * PAST_THE_LONG_WAIT_MS);
  await agyStreams(world, "agent_message_chunk", WOKE);
  agyWrites(world, [wake(WAKE_STEP)]);

  await waitUntil(() => sessionStates(world).at(-1) === "idle");
  await endSession(world);
  expect(sessionStates(world)).toEqual(OWN_TURN_ENDED);
});

test("a wake read while agy stops what the person interrupted begins no turn that would outlast the stop", async () => {
  const world = await startWorld(PAST_THE_LONG_WAIT_MS * PAST_THE_LONG_WAIT_MS);
  backgroundTheSuite(world);
  await waitUntil(() => resultsOf(world).length === 1);
  world.stdin.push(controlLine("stop-1", { subtype: "interrupt" }));
  await waitUntil(() => world.agy.calls.some((call) => call.method === "stop"));

  agyWrites(world, [wake(WAKE_STEP)]);
  world.firstPrompt.resolve({ kind: "result", result: { stopReason: "cancelled" } });
  await Bun.sleep(PAST_A_REPLYS_WAITS_MS);
  expect(sessionStates(world).at(-1)).toBe("idle");
  expect(recordSaysBusy(world)).toBe(false);
  await endSession(world);
});
