import { afterAll, expect, setDefaultTimeout, test } from "bun:test";
import { agyLogIn, messagesGivenIn } from "./_acp-fake-agy-control.adapter.ts";
import { endSuite } from "./_acp-job-probe.adapter.ts";
import { type End, endEach } from "./_acp-owned-processes.ts";
import { cardsShown, putAsideUntilTold, SHOWN_AGAIN } from "./_acp-stop-cards.ts";
import { accountCarried, falseEnds, runningRowFaults, toldOf, unaskedFaults } from "./_acp-stop-claims.ts";
import { gone, startJob } from "./_acp-stop-commands.ts";
import { isSuccess, replyTo, unmadeIn } from "./_acp-stop-frames.ts";
import { notingCommand } from "./_acp-stop-jobs.ts";
import {
  answer,
  closeSession,
  control,
  controlReply,
  conversationOf,
  held,
  heldPromptsOf,
  inSession,
  openSession,
  requestControl,
  rowEnded,
  type Session,
  say,
  stop,
  turn,
  userLine,
} from "./_acp-stop-scene.ts";
import { agyDies, behindLauncher, clear, outliving } from "./_acp-stop-session-scene.ts";
import { queueMarksOf, timesSaid, transcriptOf } from "./_acp-stop-transcript.ts";
import type { JsonRecord } from "./acp.types.ts";
import { recordField, stringField } from "./acp-json.policy.ts";

/*
 * The product check for Stop on a Gemini session in Claude Desktop (`acp-stop-product.integration.test.ts`), here
 * across the session's changes of connection: `agy` lost and another taking the conversation, the launcher closed
 * and the session resumed, a clear, another Gemini model, the launcher killed. A command that outlives the
 * connection it was started on is neither ended nor signalled by the change. It is accounted for
 * (`accountCarried`): Desktop has a row for it whose Stop reaches it alone, or is told that its state is not
 * known. What the new connection starts in its place is never signalled for it.
 */

const TEST_TIMEOUT_MS = 180_000;
const OTHER_MODEL = "claude-antigravity--gem-4-argon";
/** That model by the name `agy` lists it under, which is what the card and the pending changes say. */
const OTHER_SHOWN = "gemini-4-argon";
const QUESTION = "Is it still running?";
/**
 * How long the translator and its `agy` may outlive a launcher that was killed: twice the five seconds the
 * launcher itself gives a translator it is ending.
 */
const OUTLIVE_BOUND_MS = 10_000;

setDefaultTimeout(TEST_TIMEOUT_MS);
afterAll(endSuite);

test("after agy is lost and another takes the conversation, the command left running is accounted for and never ended unasked", async () => {
  await inSession(async (session) => {
    const command = notingCommand(session.world);
    const left = await startJob(session, { name: "left", callId: "call-a", command });
    await answer(session, "It is running.");

    await agyDies(session);
    const from = session.world.frames.length;
    await say(session, "Are you there?");
    // The `agy` that took the conversation runs the same command under the same call id.
    const replacement = await startJob(session, { name: "replacement", callId: "call-a", command });
    await answer(session, "I am back, and it is running.");

    // The command the lost `agy` left is still the person's to stop, and whatever is done reaches it alone.
    expect(await accountCarried(session, { job: left.job, row: left.row, from })).toEqual([]);
    expect(await unaskedFaults(session, replacement.job)).toEqual([]);
    await turn(session, "What is still running?");
    expect(runningRowFaults(session, replacement)).toEqual([]);
    expect(await closeSession(session)).toBe(0);
    expect(await unaskedFaults(session, replacement.job)).toEqual([]);
    expect(falseEnds(session)).toEqual([]);
  });
});

test("after the launcher is closed and the session resumed, a command still running is accounted for and never ended unasked", async () => {
  const ends: End[] = [];
  try {
    const sessionId = crypto.randomUUID();
    const first = await openSession(ends, { sessionArgs: ["--session-id", sessionId] });
    const command = notingCommand(first.world);
    const left = await startJob(first, { name: "left", callId: "call-a", command });
    await answer(first, "It is running.");
    expect(await closeSession(first)).toBe(0);
    expect(falseEnds(first)).toEqual([]);

    const second = await openSession(ends, { root: first.world.root, sessionArgs: ["--resume", sessionId] });
    second.jobs.push(left.job);
    // The resumed conversation runs the same command under the same call id.
    const replacement = await startJob(second, { name: "replacement", callId: "call-a", command });
    await answer(second, "I am back, and it is running.");

    // The command the closed launcher left is restored with a Stop that reaches it alone, or told as unresolved.
    expect(await accountCarried(second, { job: left.job, row: left.row, from: 0, before: first })).toEqual(
      [],
    );
    expect(await unaskedFaults(second, replacement.job)).toEqual([]);
    await turn(second, "What is still running?");
    expect(runningRowFaults(second, replacement)).toEqual([]);
    expect(await closeSession(second)).toBe(0);
    expect(await unaskedFaults(second, replacement.job)).toEqual([]);
    expect(falseEnds(second)).toEqual([]);
  } finally {
    endEach(ends);
  }
});

test("after a clear, the old conversation's command is accounted for, and the new one's of the same call is never ended for it", async () => {
  await inSession(async (session) => {
    const command = notingCommand(session.world);
    const left = await startJob(session, { name: "left", callId: "call-a", command });
    await answer(session, "It is running.");

    const from = session.world.frames.length;
    await clear(session);
    await say(session, "Begin again.");
    session.conversationId = await conversationOf(session);
    // The new conversation numbers its calls and steps from the start again.
    const again = { name: "replacement", callId: "call-a", step: left.job.step, command };
    const replacement = await startJob(session, again);
    await answer(session, "It is running.");
    expect(replacement.job.taskId).not.toBe(left.job.taskId);

    expect(await accountCarried(session, { job: left.job, row: left.row, from })).toEqual([]);
    expect(await unaskedFaults(session, replacement.job)).toEqual([]);
    await turn(session, "What is still running?");
    expect(runningRowFaults(session, replacement)).toEqual([]);
    expect(await closeSession(session)).toBe(0);
    expect(await unaskedFaults(session, replacement.job)).toEqual([]);
    expect(falseEnds(session)).toEqual([]);
  });
});

/** The setting names that wait for `agy`'s work to end, as Desktop is told them. */
async function pendingOf(session: Session): Promise<unknown> {
  const settings = await control(session, { subtype: "get_settings" });
  return recordField(recordField(settings, "response"), "response")?.pending;
}

/** The texts of the messages any `agy` of the session was given. */
async function givenTexts(session: Session): Promise<readonly string[]> {
  return (await messagesGivenIn(session.world.root)).map(({ text }) => text);
}

/** What the `agy` started last was started with. */
async function lastStartedWith(session: Session): Promise<string> {
  const started = (await agyLogIn(session.world.root)).findLast((entry) => entry.event === "started");
  return JSON.stringify(started?.args ?? []);
}

test("Wait preserves work, and a message sent after a model and effort change waits until agy takes them at idle", async () => {
  await inSession(async (session) => {
    const left = await startJob(session, { name: "left", command: notingCommand(session.world) });
    await answer(session, "It is running.");

    const agys = session.world.agyCount();
    session.changePick = "Wait";
    const modelRequest = requestControl(session, { subtype: "set_model", model: OTHER_MODEL });
    const eased = { subtype: "apply_flag_settings", settings: { effortLevel: "low" } };
    const effortRequest = requestControl(session, eased);
    expect(await pendingOf(session)).toEqual([`model ${OTHER_SHOWN}`, "effort low"]);
    expect(replyTo(session.world.frames, modelRequest)).toBeUndefined();
    expect(replyTo(session.world.frames, effortRequest)).toBeUndefined();

    // Written for the model picked: the agy that runs the old one is not given it, and its work goes on.
    session.world.send(userLine(QUESTION));
    expect(await pendingOf(session)).toEqual([`model ${OTHER_SHOWN}`, "effort low"]);
    expect(await givenTexts(session)).not.toContain(QUESTION);
    expect(session.world.agyCount()).toBe(agys);
    expect(await unaskedFaults(session, left.job)).toEqual([]);
    expect(runningRowFaults(session, left)).toEqual([]);

    // Put aside, the card that stays comes back, and past the limit a line says what waits and how to go on.
    expect(await putAsideUntilTold(session.world)).toBe(SHOWN_AGAIN);
    expect(await givenTexts(session)).not.toContain(QUESTION);

    // The person ends the work themself. agy is idle, takes both changes, and the message starts the next agy on them.
    expect(unmadeIn(await stop(session, left.row))).toBe("");
    await gone(session, left.job);
    await rowEnded(session, left.row);
    expect(toldOf(session, left.row)).toEqual(["stopped"]);
    await (await session.world.agy()).cue({ cue: "endTurn" });
    expect(isSuccess(await controlReply(session, modelRequest))).toBe(true);
    expect(isSuccess(await controlReply(session, effortRequest))).toBe(true);
    await held(session, QUESTION);
    expect(session.world.agyCount()).toBe(agys + 1);
    expect(await lastStartedWith(session)).toContain("argon");
    expect((await givenTexts(session)).filter((text) => text.includes(QUESTION))).toHaveLength(1);
    await answer(session, "No, you stopped it.");
    expect(await closeSession(session)).toBe(0);
    expect(falseEnds(session)).toEqual([]);
  });
});

test("dropping the change sends a message that waited for the model on at once, to the agy that kept its work", async () => {
  await inSession(async (session) => {
    const left = await startJob(session, { name: "left", command: notingCommand(session.world) });
    await answer(session, "It is running.");

    const agys = session.world.agyCount();
    session.changePick = "Wait";
    const modelRequest = requestControl(session, { subtype: "set_model", model: OTHER_MODEL });
    expect(await pendingOf(session)).toEqual([`model ${OTHER_SHOWN}`]);
    session.world.send(userLine(QUESTION));
    expect(await pendingOf(session)).toEqual([`model ${OTHER_SHOWN}`]);
    expect(await givenTexts(session)).not.toContain(QUESTION);

    // Picked again, the card comes back. Typed, its choice does what the button does: the change is dropped, and the
    // words are the person's answer, never a message for Gemini.
    const shown = cardsShown(session.world.frames);
    const again = requestControl(session, { subtype: "set_model", model: OTHER_MODEL });
    await session.world.until({
      what: "the card of the change picked again",
      settled: () => cardsShown(session.world.frames) > shown,
    });
    const typed = userLine("Keep current settings");
    session.world.send(typed);
    expect(isSuccess(await controlReply(session, modelRequest))).toBe(false);
    expect(isSuccess(await controlReply(session, again))).toBe(false);
    await held(session, QUESTION);
    expect(await givenTexts(session)).not.toContain("Keep current settings");
    expect(await pendingOf(session)).toBeUndefined();
    expect(session.world.agyCount()).toBe(agys);
    expect(await lastStartedWith(session)).not.toContain("argon");
    expect(await unaskedFaults(session, left.job)).toEqual([]);
    await answer(session, "Yes, it is.");

    // Opened again, the session shows the typed words once, as the person's own, and Desktop's queue holds nothing
    // of them to send later: they were said and done, never withdrawn.
    await session.world.until({
      what: "the typed choice in the transcript",
      settled: async () => timesSaid(await transcriptOf(session), "Keep current settings") > 0,
    });
    const reopened = await transcriptOf(session);
    expect(timesSaid(reopened, "Keep current settings")).toBe(1);
    expect(queueMarksOf(reopened, stringField(typed, "uuid") ?? "")).not.toContain("remove");
    expect(unmadeIn(await stop(session, left.row))).toBe("");
    await gone(session, left.job);
    expect(await closeSession(session)).toBe(0);
    expect(falseEnds(session)).toEqual([]);
  });
});

test("a Stop reaches a message that waits for the model: it is answered as stopped, and agy and its command go on", async () => {
  await inSession(async (session) => {
    const left = await startJob(session, { name: "left", command: notingCommand(session.world) });
    await answer(session, "It is running.");

    const agys = session.world.agyCount();
    session.changePick = "Wait";
    const modelRequest = requestControl(session, { subtype: "set_model", model: OTHER_MODEL });
    expect(await pendingOf(session)).toEqual([`model ${OTHER_SHOWN}`]);
    session.world.send(userLine(QUESTION));
    // Words nobody typed name no choice on the card, whatever they say: a program's message waits like any other.
    session.world.send({ ...userLine("Switch now"), origin: { kind: "task-notification" } });
    expect(await pendingOf(session)).toEqual([`model ${OTHER_SHOWN}`]);

    await control(session, { subtype: "interrupt" });
    const result = await session.world.frame({
      what: "the stopped message's result",
      wanted: (frame: JsonRecord): boolean => frame.type === "result" && frame.stop_reason === "cancelled",
    });
    expect(result.duration_ms).toBe(0);
    // The message is the person's again: agy was never given it, and the model still waits for the work.
    expect(await givenTexts(session)).not.toContain(QUESTION);
    expect(await givenTexts(session)).not.toContain("Switch now");
    expect(session.world.agyCount()).toBe(agys);
    expect(await pendingOf(session)).toEqual([`model ${OTHER_SHOWN}`]);
    expect(replyTo(session.world.frames, modelRequest)).toBeUndefined();
    expect(await unaskedFaults(session, left.job)).toEqual([]);
    // A second Stop finds nothing more to stop.
    await control(session, { subtype: "interrupt" });
    expect(await unaskedFaults(session, left.job)).toEqual([]);
    // No Stop reached the program's message either: once the person drops the change, agy is given it.
    session.world.send(userLine("Keep current settings"));
    await held(session, "Switch now");
    expect(isSuccess(await controlReply(session, modelRequest))).toBe(false);
    await answer(session, "Noted.");
    expect(unmadeIn(await stop(session, left.row))).toBe("");
    await gone(session, left.job);
    expect(await closeSession(session)).toBe(0);
  });
});

test("when the launcher is killed while agy holds the person's message, its translator and agy end within a bound", async () => {
  await inSession(async (session) => {
    const left = await startJob(session, { name: "left", command: notingCommand(session.world) });
    // The turn is open, as when Desktop kills the CLI mid-turn: `agy` still holds the person's message.
    expect(await heldPromptsOf(session)).toHaveLength(1);
    const behind = await behindLauncher(session);
    expect([...behind.values()]).toContain("the translator");

    session.world.killLauncher();
    // Nobody is left to read them or to answer them: neither goes on past the bound.
    expect(await outliving(behind, OUTLIVE_BOUND_MS)).toEqual([]);
    // Nobody pressed Stop: the command the turn started is ended and signalled by nothing.
    expect(await unaskedFaults(session, left.job)).toEqual([]);
  });
});
