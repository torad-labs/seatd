import { afterAll, expect, setDefaultTimeout, test } from "bun:test";
import { endSuite } from "./_acp-job-probe.adapter.ts";
import { toldByReply, toldOf } from "./_acp-stop-claims.ts";
import { isSuccess, replyTo } from "./_acp-stop-frames.ts";
import {
  answer,
  closeSession,
  control,
  inSession,
  requestStop,
  rowEnded,
  stopReply,
  turn,
} from "./_acp-stop-scene.ts";
import {
  bystanderFaults,
  endsTold,
  startCrew,
  takesStep,
  unconfirmedFaults,
} from "./_acp-stop-subagent-scene.ts";

/*
 * The product check for Stop on a Gemini session in Claude Desktop (`acp-stop-product.integration.test.ts`), here on
 * a subagent's row. A subagent is told to go no further at its next step, and has ended only then. Desktop ends the
 * row the moment Stop is answered with success, so success is true only once the subagent has ended. Until then Stop
 * is refused with a plain error, the row stays listed, and the end is told once when it comes, however late and
 * however often it is told. Another subagent and a running command are left alone throughout, and the parent
 * conversation goes on taking prompts.
 */

const TEST_TIMEOUT_MS = 180_000;
/** How often a subagent that works on tells its end. */
const TWICE = 2;
/**
 * The two true answers to a Stop, each with the ends told by then. Which one a subagent that works on gets is a matter
 * of how fast this machine runs its hooks, so either will do (`acp-session-stop-subagent.service.test.ts` has the wait).
 */
const TRUE_ANSWERS = [
  { kind: "stopped", told: ["stopped"] },
  { kind: "requested", told: [] },
];

setDefaultTimeout(TEST_TIMEOUT_MS);
afterAll(endSuite);

test("Stop of a subagent that works on ends it, says so only once it has ended, and its end is told once though agy has it twice", async () => {
  await inSession(async (session) => {
    const crew = await startCrew(session, true);
    const requestId = requestStop(session, crew.target.row);

    const { kind } = await stopReply(session, requestId);
    const told = toldByReply(session, { requestId, row: crew.target.row });
    expect(TRUE_ANSWERS).toContainEqual({ kind, told: [...told] });
    await rowEnded(session, crew.target.row);
    await session.world.until({
      what: "the reviewer's end told twice",
      settled: async () => (await endsTold(session, crew.target)) >= TWICE,
    });

    // The parent's turn ends and it takes another: everything agy told before them has been read by then.
    await answer(session, "The reviewer was stopped.");
    await turn(session, "What is still running?");
    expect(await bystanderFaults(session, crew)).toEqual([]);
    expect(await closeSession(session)).toBe(0);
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

    // The end is told while the Stop may still wait for it: answered either way, the row ends once, as stopped.
    await takesStep(session, crew.target);
    expect(["stopped", "requested"]).toContain((await stopReply(session, requestId)).kind);
    await rowEnded(session, crew.target.row);
    await takesStep(session, crew.target);

    await answer(session, "The reviewer was stopped.");
    await turn(session, "What is still running?");
    expect(await bystanderFaults(session, crew)).toEqual([]);
    expect(await closeSession(session)).toBe(0);
    expect(toldOf(session, crew.target.row)).toEqual(["stopped"]);
  });
});

test("Stop of a subagent agy has not ended in time is refused, keeps its row, and the late end is told once", async () => {
  await inSession(async (session) => {
    const crew = await startCrew(session, false);
    const requestId = requestStop(session, crew.target.row);
    expect(await unconfirmedFaults(session, { crew, requestId })).toEqual([]);

    // The parent goes on while the subagent is still to end.
    await answer(session, "The reviewer was asked to stop.");
    await turn(session, "What is still running?");
    expect(toldOf(session, crew.target.row)).toEqual([]);

    // `agy` tells the end late, and then again.
    await takesStep(session, crew.target);
    await rowEnded(session, crew.target.row);
    await takesStep(session, crew.target);
    await turn(session, "And now?");
    expect(await bystanderFaults(session, crew)).toEqual([]);
    expect(await closeSession(session)).toBe(0);
    expect(toldOf(session, crew.target.row)).toEqual(["stopped"]);
  });
});

test("Stop of a subagent agy never ends is refused each time it is pressed, and its row is never ended or dropped", async () => {
  await inSession(async (session) => {
    const crew = await startCrew(session, false);
    const first = requestStop(session, crew.target.row);
    expect(await unconfirmedFaults(session, { crew, requestId: first })).toEqual([]);

    await answer(session, "The reviewer was asked to stop.");
    await turn(session, "What is still running?");
    const second = requestStop(session, crew.target.row);
    expect(await unconfirmedFaults(session, { crew, requestId: second })).toEqual([]);

    await turn(session, "And now?");
    expect(await bystanderFaults(session, crew)).toEqual([]);
    expect(await closeSession(session)).toBe(0);
    expect(toldOf(session, crew.target.row)).toEqual([]);
  });
});
