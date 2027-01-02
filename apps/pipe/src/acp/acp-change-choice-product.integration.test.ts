import { afterAll, expect, setDefaultTimeout, test } from "bun:test";
import {
  givenTexts,
  isShownAsSaid,
  lastStartedWith,
  OTHER_MODEL,
  OTHER_SHOWN,
  pendingOf,
} from "./_acp-change-scene.ts";
import { endSuite } from "./_acp-job-probe.adapter.ts";
import { type End, endEach } from "./_acp-owned-processes.ts";
import { falseEnds, unaskedFaults } from "./_acp-stop-claims.ts";
import { startJob } from "./_acp-stop-commands.ts";
import { isSuccess, resultsIn } from "./_acp-stop-frames.ts";
import { notingCommand } from "./_acp-stop-jobs.ts";
import {
  answer,
  controlReply,
  held,
  inSession,
  openSession,
  requestControl,
  turn,
  userLine,
} from "./_acp-stop-scene.ts";
import { agyDies } from "./_acp-stop-session-scene.ts";
import { queueMarksOf, timesSaid, transcriptOf } from "./_acp-stop-transcript.ts";
import { stringField } from "./acp-json.policy.ts";

/*
 * The product check of what becomes of a model picked while `agy` has work running, for a Gemini session in Claude
 * Desktop, past the choices on the card themselves (`acp-stop-product-connection.integration.test.ts`): a choice typed
 * while a turn runs, Desktop closing its input while the change still waits, and the `agy` whose work the change
 * waited for ending first, between two turns or in the middle of one.
 */

const TEST_TIMEOUT_MS = 180_000;
const QUESTION = "Is it still running?";
/** What the scene's session is opened with (`openSession`). */
const FIRST_MESSAGE = "Start the work.";

setDefaultTimeout(TEST_TIMEOUT_MS);
afterAll(endSuite);

test("a card's choice typed while a turn runs is shown as the person's message at once, each time, and never sent to agy", async () => {
  await inSession(async (session) => {
    // The session's first turn is open: the model is picked while it runs, and the person chooses to wait.
    const results = resultsIn(session.world.frames);
    session.changePick = "Wait";
    const request = requestControl(session, { subtype: "set_model", model: OTHER_MODEL });
    expect(await pendingOf(session)).toEqual([`model ${OTHER_SHOWN}`]);

    // Typed, the choice is theirs to see now. It does not wait for its place behind the turn, where Desktop would
    // offer to send it.
    const typed = userLine("wait");
    const again = userLine("Wait");
    for (const line of [typed, again]) {
      const uuid = stringField(line, "uuid") ?? "";
      session.world.send(line);
      await session.world.until({
        what: "the typed choice shown as the person's message",
        settled: () => isShownAsSaid(session, uuid),
      });
    }
    expect(resultsIn(session.world.frames)).toBe(results);
    expect(await pendingOf(session)).toEqual([`model ${OTHER_SHOWN}`]);

    // The turn ends and the change is made. Neither choice was a message for Gemini.
    await answer(session, "The work is done.");
    expect(isSuccess(await controlReply(session, request))).toBe(true);
    expect(await session.world.close()).toBe(0);
    const given = await givenTexts(session);
    expect(given.filter((text) => text.toLowerCase().includes("wait"))).toEqual([]);

    // Opened again, each is there once, taken from Desktop's queue as a message shown is, never withdrawn.
    const reopened = await transcriptOf(session);
    expect(timesSaid(reopened, "wait")).toBe(1);
    expect(timesSaid(reopened, "Wait")).toBe(1);
    expect(queueMarksOf(reopened, stringField(typed, "uuid") ?? "")).toEqual(["enqueue", "dequeue"]);
    expect(queueMarksOf(reopened, stringField(again, "uuid") ?? "")).toEqual(["enqueue", "dequeue"]);
  });
});

test("Desktop closing while a model waits for a command with no end closes the session at once: the command runs on and the held message stays the person's to send", async () => {
  const ends: End[] = [];
  try {
    const sessionId = crypto.randomUUID();
    const first = await openSession(ends, { sessionArgs: ["--session-id", sessionId] });
    const left = await startJob(first, { name: "left", command: notingCommand(first.world) });
    await answer(first, "It is running.");

    const agys = first.world.agyCount();
    first.changePick = "Wait";
    requestControl(first, { subtype: "set_model", model: OTHER_MODEL });
    expect(await pendingOf(first)).toEqual([`model ${OTHER_SHOWN}`]);
    const waiting = userLine(QUESTION);
    const uuid = stringField(waiting, "uuid") ?? "";
    first.world.send(waiting);
    expect(await pendingOf(first)).toEqual([`model ${OTHER_SHOWN}`]);

    // Desktop closes its input. Nothing ends the command, so the change would wait for it without end.
    expect(await first.world.close()).toBe(0);
    expect(await unaskedFaults(first, left.job)).toEqual([]);
    expect(falseEnds(first)).toEqual([]);
    // No turn was started for the message: no agy was given it, and none was started on the model picked.
    expect(await givenTexts(first)).not.toContain(QUESTION);
    expect(first.world.agyCount()).toBe(agys);
    // It is in Desktop's queue, once, and in no row of the transcript: theirs to send, never shown as sent.
    const closed = await transcriptOf(first);
    expect(queueMarksOf(closed, uuid)).toEqual(["enqueue"]);
    expect(timesSaid(closed, QUESTION)).toBe(0);

    // Opened again, the session sends nothing of its own accord, and the command is still the one left running.
    const second = await openSession(ends, { root: first.world.root, sessionArgs: ["--resume", sessionId] });
    second.jobs.push(left.job);
    await answer(second, "I am back.");
    expect((await givenTexts(second)).filter((text) => text.includes(QUESTION))).toEqual([]);
    expect(await unaskedFaults(second, left.job)).toEqual([]);
    expect(await second.world.close()).toBe(0);
    const reopened = await transcriptOf(second);
    expect(queueMarksOf(reopened, uuid)).toEqual(["enqueue"]);
    expect(timesSaid(reopened, QUESTION)).toBe(0);
  } finally {
    endEach(ends);
  }
});

test("a model that waits when its agy ends is made: the agy started next runs it and is given the held message, and the command runs on", async () => {
  await inSession(async (session) => {
    const left = await startJob(session, { name: "left", command: notingCommand(session.world) });
    await answer(session, "It is running.");

    const agys = session.world.agyCount();
    session.changePick = "Wait";
    const request = requestControl(session, { subtype: "set_model", model: OTHER_MODEL });
    expect(await pendingOf(session)).toEqual([`model ${OTHER_SHOWN}`]);
    session.world.send(userLine(QUESTION));
    expect(await pendingOf(session)).toEqual([`model ${OTHER_SHOWN}`]);
    expect(await givenTexts(session)).not.toContain(QUESTION);

    // The work the change waited for went with its agy: nothing is left to wait for, and nothing to pick again.
    await agyDies(session);
    expect(isSuccess(await controlReply(session, request))).toBe(true);
    await held(session, QUESTION);
    expect(session.world.agyCount()).toBe(agys + 1);
    expect(await lastStartedWith(session)).toContain("argon");
    expect((await givenTexts(session)).filter((text) => text.includes(QUESTION))).toHaveLength(1);
    expect(await pendingOf(session)).toBeUndefined();
    await answer(session, "Yes, it is.");
    expect(await unaskedFaults(session, left.job)).toEqual([]);
    expect(await session.world.close()).toBe(0);
    expect(falseEnds(session)).toEqual([]);
  });
});

test("a model that waits when its agy dies in the middle of a turn is made: the agy started next runs it, takes the turn again and is given the held message once", async () => {
  await inSession(async (session) => {
    // The session's first turn is open: the model is picked in it, a message is sent behind the pick, and `agy` dies.
    const agys = session.world.agyCount();
    session.changePick = "Wait";
    const request = requestControl(session, { subtype: "set_model", model: OTHER_MODEL });
    expect(await pendingOf(session)).toEqual([`model ${OTHER_SHOWN}`]);
    session.world.send(userLine(QUESTION));
    expect(await pendingOf(session)).toEqual([`model ${OTHER_SHOWN}`]);
    expect(await givenTexts(session)).not.toContain(QUESTION);

    // The turn the change waited for went with its agy. The pick is not lost with it, and nothing asks for it again:
    // the agy started next runs the model picked, and is given the turn's message again.
    await agyDies(session);
    expect(isSuccess(await controlReply(session, request))).toBe(true);
    await held(session, FIRST_MESSAGE);
    expect(session.world.agyCount()).toBe(agys + 1);
    expect(await lastStartedWith(session)).toContain("argon");
    expect(await pendingOf(session)).toBeUndefined();
    expect(await givenTexts(session)).not.toContain(QUESTION);
    await answer(session, "Back at work.");

    // The message that waited behind the pick follows that turn, the once, and later turns run on the same agy.
    await held(session, QUESTION);
    await answer(session, "Yes, it is.");
    await turn(session, "And now?");
    expect(session.world.agyCount()).toBe(agys + 1);
    expect((await givenTexts(session)).filter((text) => text.includes(QUESTION))).toHaveLength(1);
    expect(await session.world.close()).toBe(0);
  });
});
