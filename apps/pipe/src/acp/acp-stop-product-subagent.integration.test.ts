import { afterAll, expect, setDefaultTimeout, test } from "bun:test";
import { endSuite } from "./_acp-job-probe.adapter.ts";
import { toldOf } from "./_acp-stop-claims.ts";
import { isSuccess, replyTo } from "./_acp-stop-frames.ts";
import {
  answer,
  closeSession,
  control,
  inSession,
  requestStop,
  rowEnded,
  stop,
  stopReply,
  turn,
} from "./_acp-stop-scene.ts";
import {
  bystanderFaults,
  cancelled,
  sentTo,
  startCrew,
  tellEnd,
  unconfirmedFaults,
} from "./_acp-stop-subagent-scene.ts";

/*
 * The product check for Stop on a Gemini session in Claude Desktop (`acp-stop-product.integration.test.ts`), here on
 * a subagent's row. A subagent is cancelled by asking `agy`, and only `agy` can tell that it ended. Desktop ends the
 * row the moment Stop is answered with success, so success is true only once `agy` has told that subagent's end.
 * Until then Stop is refused with a plain error, the row stays listed, and the end is told once when it comes,
 * however late and however often `agy` tells it. Another subagent and a running command are left alone throughout,
 * and the parent conversation goes on taking prompts.
 *
 * The `agy` here is the stand-in, which tells a subagent's end as the end of its spawning call, cancelled. What the
 * live `agy` sends for a cancelled subagent has not been observed, so these scenarios prove what seatd-pipe tells
 * Desktop for each thing `agy` might do, not what `agy` does.
 */

const TEST_TIMEOUT_MS = 60_000;
/** A subagent that tells its end the moment it is cancelled, and then tells it again. */
const TWICE = 2;
/** A subagent that tells nothing when it is cancelled, until the test cues it. */
const SILENT = 0;

setDefaultTimeout(TEST_TIMEOUT_MS);
afterAll(endSuite);

test("Stop of a subagent agy ends at once succeeds, and its end is told once though agy tells it twice", async () => {
  await inSession(async (session) => {
    const crew = await startCrew(session, TWICE);

    expect((await stop(session, crew.target.row)).kind).toBe("stopped");
    await rowEnded(session, crew.target.row);
    expect((await sentTo(session, crew.target)).confirmations).toBeGreaterThanOrEqual(TWICE);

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
    const crew = await startCrew(session, SILENT);
    const requestId = requestStop(session, crew.target.row);
    await cancelled(session, crew.target);

    // `agy` has the cancel and has told nothing: a second control is answered, and the Stop is no success.
    await control(session, { subtype: "mcp_status" });
    expect(isSuccess(replyTo(session.world.frames, requestId))).toBe(false);
    expect(toldOf(session, crew.target.row)).toEqual([]);

    // The end is told while the Stop may still wait for it: answered either way, the row ends once, as stopped.
    await tellEnd(session, crew.target);
    expect(["stopped", "requested"]).toContain((await stopReply(session, requestId)).kind);
    await rowEnded(session, crew.target.row);
    await tellEnd(session, crew.target);

    await answer(session, "The reviewer was stopped.");
    await turn(session, "What is still running?");
    expect(await bystanderFaults(session, crew)).toEqual([]);
    expect(await closeSession(session)).toBe(0);
    expect(toldOf(session, crew.target.row)).toEqual(["stopped"]);
  });
});

test("Stop of a subagent agy has not ended in time is refused, keeps its row, and the late end is told once", async () => {
  await inSession(async (session) => {
    const crew = await startCrew(session, SILENT);
    const requestId = requestStop(session, crew.target.row);
    expect(await unconfirmedFaults(session, { crew, requestId })).toEqual([]);

    // The parent goes on while the subagent is still to end.
    await answer(session, "The reviewer was asked to stop.");
    await turn(session, "What is still running?");
    expect(toldOf(session, crew.target.row)).toEqual([]);

    // `agy` tells the end late, and then again.
    await tellEnd(session, crew.target);
    await rowEnded(session, crew.target.row);
    await tellEnd(session, crew.target);
    await turn(session, "And now?");
    expect(await bystanderFaults(session, crew)).toEqual([]);
    expect(await closeSession(session)).toBe(0);
    expect(toldOf(session, crew.target.row)).toEqual(["stopped"]);
  });
});

test("Stop of a subagent agy never ends is refused each time it is pressed, and its row is never ended or dropped", async () => {
  await inSession(async (session) => {
    const crew = await startCrew(session, SILENT);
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
