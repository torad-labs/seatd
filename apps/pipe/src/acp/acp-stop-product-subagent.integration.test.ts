import { afterAll, expect, setDefaultTimeout, test } from "bun:test";
import { endSuite } from "./_acp-job-probe.adapter.ts";
import { toldByReply, toldOf } from "./_acp-stop-claims.ts";
import { isSuccess, listsFrom, replyTo } from "./_acp-stop-frames.ts";
import { saidBy, stopQuestionsIn } from "./_acp-stop-question.ts";
import {
  answer,
  control,
  endsTurn,
  held,
  inSession,
  requestStop,
  rowEnded,
  stopReply,
  turn,
} from "./_acp-stop-scene.ts";
import { killsSubagent, subagentSteps } from "./_acp-stop-session-scene.ts";
import { bystanderFaults, endsTold, startCrew } from "./_acp-stop-subagent-scene.ts";

/*
 * The product check for Stop on a Gemini session in Claude Desktop (`acp-stop-product.integration.test.ts`), here on
 * a subagent's row. A subagent is told to go no further at its next step. One that takes none is ended by `agy`'s
 * own tool, and where that does not come the person is asked. A Stop that is still being carried out when it has to be
 * answered fails in nothing: its row is listed again, and the end is told once when it comes, however late and however
 * often it is told. Another subagent and a running command are left alone throughout, and the parent
 * conversation goes on taking prompts.
 */

const TEST_TIMEOUT_MS = 180_000;
/** What has `agy` read what the person did in Desktop (`agy-hand-over-words.policy.ts`). */
const PERSON_ACTED = "The user did something in Claude Desktop";
/** How often a subagent that works on tells its end. */
const TWICE = 2;

setDefaultTimeout(TEST_TIMEOUT_MS);
afterAll(endSuite);

test("Stop of a subagent that works on ends it, says so only once it has ended, and its end is told once though agy has it twice", async () => {
  await inSession(async (session) => {
    const crew = await startCrew(session, true);
    const requestId = requestStop(session, crew.target.row);

    expect((await stopReply(session, requestId)).kind).toBe("stopped");
    expect(toldByReply(session, { requestId, row: crew.target.row })).toEqual(["stopped"]);
    await rowEnded(session, crew.target.row);
    await session.world.until({
      what: "the reviewer's end told twice",
      settled: async () => (await endsTold(session, crew.target)) >= TWICE,
    });

    // The parent's turn ends and it takes another: everything agy told before them has been read by then.
    await answer(session, "The reviewer was stopped.");
    await turn(session, "What is still running?");
    expect(await bystanderFaults(session, crew)).toEqual([]);
    expect(await session.world.close()).toBe(0);
    expect(toldOf(session, crew.target.row)).toEqual(["stopped"]);
  });
});

test("Stop of a subagent is not answered with success before agy tells its end, and that end is then told once", async () => {
  await inSession(async (session) => {
    const crew = await startCrew(session, false);
    const requestId = requestStop(session, crew.target.row);

    // The subagent has taken no step since: a second control is answered, and the Stop is no success.
    await control(session, { subtype: "mcp_status" });
    expect(isSuccess(replyTo(session.world.frames, requestId))).toBe(false);
    expect(toldOf(session, crew.target.row)).toEqual([]);

    // The end is told while the Stop may still wait for it: the row ends once, as stopped.
    await subagentSteps(session, crew.target.conversation);
    expect((await stopReply(session, requestId)).kind).toBe("stopped");
    await rowEnded(session, crew.target.row);
    await subagentSteps(session, crew.target.conversation);

    await answer(session, "The reviewer was stopped.");
    await turn(session, "What is still running?");
    expect(await bystanderFaults(session, crew)).toEqual([]);
    expect(await session.world.close()).toBe(0);
    expect(toldOf(session, crew.target.row)).toEqual(["stopped"]);
  });
});

// Give the idle parent its own permission exchange within the real Stop deadline, even under Rosetta.
const it: typeof test.serial = test.serial;
it("Stop of a subagent that takes no step has the model end that one alone with agy's own tool, though no turn was running", async () => {
  await inSession(async (session) => {
    const crew = await startCrew(session, false);
    await answer(session, "The reviewer is at work.");
    const requestId = requestStop(session, crew.target.row);
    await held(session, PERSON_ACTED);
    await killsSubagent(session, crew.target.conversation);

    expect((await stopReply(session, requestId)).kind).toBe("stopped");
    await rowEnded(session, crew.target.row);
    await endsTurn(session, "It was stopped.");
    await turn(session, "What is still running?");
    expect(await bystanderFaults(session, crew)).toEqual([]);
    expect(await session.world.close()).toBe(0);
    expect(toldOf(session, crew.target.row)).toEqual(["stopped"]);
  });
});

test("Stop of a subagent the model does not end is answered in time, and one the person lets end by itself does, and is told once", async () => {
  await inSession(async (session) => {
    const crew = await startCrew(session, false);
    const requestId = requestStop(session, crew.target.row);
    expect((await stopReply(session, requestId)).kind).toBe("requested");
    // The scene picks the last choice, which ends nothing: the row is listed again, and nothing was told of its end.
    await control(session, { subtype: "mcp_status" });
    const { frames } = session.world;
    const answered = replyTo(frames, requestId);
    expect(answered).toBeDefined();
    const [question, ...more] = stopQuestionsIn(frames);
    expect(more).toEqual([]);
    expect(saidBy(question).question).toContain("the turn Gemini is in");
    expect(listsFrom(frames, frames.lastIndexOf(answered ?? {})).at(0)).toContain(crew.target.row);
    expect(toldOf(session, crew.target.row)).toEqual([]);

    // `agy` tells the end late, and then again. The model was told of the Stop, and hears it as its turn ends.
    await subagentSteps(session, crew.target.conversation);
    await rowEnded(session, crew.target.row);
    await subagentSteps(session, crew.target.conversation);
    await endsTurn(session, "The reviewer is at work.");
    await held(session, PERSON_ACTED);
    await answer(session, "The reviewer was stopped.");
    await turn(session, "And now?");
    expect(await bystanderFaults(session, crew)).toEqual([]);
    expect(await session.world.close()).toBe(0);
    expect(toldOf(session, crew.target.row)).toEqual(["stopped"]);
  });
});
