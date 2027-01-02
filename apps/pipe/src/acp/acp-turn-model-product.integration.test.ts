import { afterAll, expect, setDefaultTimeout, test } from "bun:test";
import { givenTexts, lastStartedWith } from "./_acp-change-scene.ts";
import { endSuite } from "./_acp-job-probe.adapter.ts";
import { isSuccess } from "./_acp-stop-frames.ts";
import {
  answer,
  control,
  controlReply,
  endsTurn,
  held,
  inSession,
  requestControl,
  type Session,
  say,
  userLine,
} from "./_acp-stop-scene.ts";
import { transcriptOf } from "./_acp-stop-transcript.ts";
import type { JsonRecord } from "./acp.types.ts";
import { arrayField, isJsonRecord, recordField, stringField } from "./acp-json.policy.ts";

/*
 * The product check of whose words a reply is, for a Gemini session in Claude Desktop. `agy` takes a model only as
 * it starts, so a model picked while a turn runs is made as that turn's `agy` goes idle. Each reply and each turn's
 * result still names the model that wrote it, live and in the transcript Desktop draws the session from again.
 */

const TEST_TIMEOUT_MS = 180_000;
const OTHER_MODEL = "claude-antigravity--gem-4-argon";
const OTHER_SHOWN = "gemini-4-argon";
const FIRST_REPLY = "Written by the model the session began with.";
const CUT_REPLY = "Half an answer by the model the session began with";
const NEXT_REPLY = "Written by the model picked meanwhile.";
const HELD_QUESTION = "A question sent behind the pick.";
const LAST_REPLY = "Written after the pick was sent again.";

setDefaultTimeout(TEST_TIMEOUT_MS);
afterAll(endSuite);

/** The model Desktop was told the session began with. */
function modelAtStart(session: Session): string {
  const init = session.world.frames.find((frame) => frame.type === "system" && frame.subtype === "init");
  return stringField(init, "model") ?? "";
}

function wordsOf(row: JsonRecord): string {
  return arrayField(recordField(row, "message"), "content")
    .filter(isJsonRecord)
    .map((block) => stringField(block, "text") ?? "")
    .join("");
}

/** Every model a reply of exactly `words` is told under in `rows`, which are live frames or transcript lines. */
function modelsNaming(rows: readonly JsonRecord[], words: string): readonly string[] {
  const models = rows
    .filter((row) => row.type === "assistant" && wordsOf(row) === words)
    .map((row) => stringField(recordField(row, "message"), "model") ?? "");
  return [...new Set(models)];
}

/** The models each turn's result from `from` on counts its usage under, in order. */
function resultModelsFrom(session: Session, from: number): readonly (readonly string[])[] {
  return session.world.frames
    .filter((frame) => frame.type === "result")
    .slice(from)
    .map((frame) => Object.keys(recordField(frame, "modelUsage") ?? {}));
}

function isResult(frame: JsonRecord): boolean {
  return frame.type === "result";
}

function resultsIn(session: Session): number {
  return session.world.frames.filter(isResult).length;
}

/** Picks the other model while the turn runs: the request, and what the translator then says waits. */
async function pickOtherModel(
  session: Session,
): Promise<{ readonly request: string; readonly pending: unknown }> {
  const request = requestControl(session, { subtype: "set_model", model: OTHER_MODEL });
  const settings = await control(session, { subtype: "get_settings" });
  return { request, pending: recordField(recordField(settings, "response"), "response")?.pending };
}

test("a reply that ends its turn as a model picked meanwhile is made names the model that wrote it, live and reloaded", async () => {
  await inSession(async (session) => {
    const began = modelAtStart(session);
    expect(began).not.toBe(OTHER_MODEL);
    const results = resultsIn(session);

    // The session's first turn is open: the model is picked while it runs.
    session.changePick = "Wait";
    const { request, pending } = await pickOtherModel(session);
    expect(pending).toEqual([`model ${OTHER_SHOWN}`]);
    // The turn's end is what makes the change: its reply and its result are the first model's all the same.
    await answer(session, FIRST_REPLY);
    expect(isSuccess(await controlReply(session, request))).toBe(true);

    await say(session, "A second question.");
    await answer(session, NEXT_REPLY);
    expect(await session.world.close()).toBe(0);

    const live = session.world.frames;
    const reloaded = await transcriptOf(session);
    expect(modelsNaming(live, FIRST_REPLY)).toEqual([began]);
    expect(modelsNaming(reloaded, FIRST_REPLY)).toEqual([began]);
    expect(modelsNaming(live, NEXT_REPLY)).toEqual([OTHER_MODEL]);
    expect(modelsNaming(reloaded, NEXT_REPLY)).toEqual([OTHER_MODEL]);
    expect(resultModelsFrom(session, results)).toEqual([[began], [OTHER_MODEL]]);
  });
});

test("a reply cut short by Switch now names the model that wrote it, and the next one the model picked", async () => {
  await inSession(async (session) => {
    const began = modelAtStart(session);
    const results = resultsIn(session);

    await (await session.world.agy()).cue({ cue: "say", text: CUT_REPLY });
    session.changePick = "Switch now";
    const request = requestControl(session, { subtype: "set_model", model: OTHER_MODEL });
    expect(isSuccess(await controlReply(session, request))).toBe(true);
    await session.world.until({
      what: "the result of the turn the switch ended",
      settled: () => resultsIn(session) > results,
    });

    await say(session, "A second question.");
    await answer(session, NEXT_REPLY);
    expect(await session.world.close()).toBe(0);

    const live = session.world.frames;
    const reloaded = await transcriptOf(session);
    expect(modelsNaming(live, CUT_REPLY)).toEqual([began]);
    expect(modelsNaming(reloaded, CUT_REPLY)).toEqual([began]);
    expect(modelsNaming(live, NEXT_REPLY)).toEqual([OTHER_MODEL]);
    expect(modelsNaming(reloaded, NEXT_REPLY)).toEqual([OTHER_MODEL]);
    expect(resultModelsFrom(session, results)).toEqual([[began], [OTHER_MODEL]]);
  });
});

test("a message held behind a model picked mid-turn is given once the pick is answered, and its reply names the model picked", async () => {
  await inSession(async (session) => {
    const began = modelAtStart(session);
    session.changePick = "Wait";
    const { request, pending } = await pickOtherModel(session);
    expect(pending).toEqual([`model ${OTHER_SHOWN}`]);
    const waiting = userLine(HELD_QUESTION);
    session.world.send(waiting);

    // The turn's `agy` writes its last reply and goes idle: the change is made, and the message that waited goes to
    // the `agy` started with it, whether Desktop's turn has ended by then or goes on with it.
    await endsTurn(session, FIRST_REPLY);
    const taken = await controlReply(session, request);
    expect(isSuccess(taken)).toBe(true);
    await held(session, HELD_QUESTION);
    expect(await lastStartedWith(session)).toContain(OTHER_SHOWN);
    await endsTurn(session, NEXT_REPLY);
    const shownAt = (words: string): number =>
      session.world.frames.findIndex((frame) => frame.type === "assistant" && wordsOf(frame) === words);
    await session.world.until({
      what: "the turn of the reply by the model picked told its end",
      settled: () =>
        shownAt(NEXT_REPLY) >= 0 && session.world.frames.findLastIndex(isResult) > shownAt(NEXT_REPLY),
    });

    // The pick was answered once the first reply was written, and before Desktop was shown the message as taken.
    const answeredAt = session.world.frames.indexOf(taken);
    const echoedAt = session.world.frames.findIndex(
      (frame) => frame.type === "user" && frame.uuid === waiting.uuid,
    );
    expect(echoedAt).toBeGreaterThan(answeredAt);
    expect(shownAt(FIRST_REPLY)).toBeGreaterThanOrEqual(0);
    expect(shownAt(FIRST_REPLY)).toBeLessThan(answeredAt);
    expect((await givenTexts(session)).filter((text) => text.includes(HELD_QUESTION))).toHaveLength(1);

    // Sent again once it is made, the pick is answered the same and changes nothing of what is shown.
    expect(isSuccess(await control(session, { subtype: "set_model", model: OTHER_MODEL }))).toBe(true);
    await say(session, "A last question.");
    await answer(session, LAST_REPLY);
    expect(await session.world.close()).toBe(0);

    const live = session.world.frames;
    const reloaded = await transcriptOf(session);
    expect(modelsNaming(live, FIRST_REPLY)).toEqual([began]);
    expect(modelsNaming(reloaded, FIRST_REPLY)).toEqual([began]);
    for (const words of [NEXT_REPLY, LAST_REPLY]) {
      expect(modelsNaming(live, words)).toEqual([OTHER_MODEL]);
      expect(modelsNaming(reloaded, words)).toEqual([OTHER_MODEL]);
    }
  });
});
