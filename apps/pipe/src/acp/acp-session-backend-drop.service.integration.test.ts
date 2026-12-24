import { afterAll, expect, setDefaultTimeout, test } from "bun:test";
import { messagesGivenIn } from "./_acp-fake-agy-control.adapter.ts";
import { endSuite } from "./_acp-job-probe.adapter.ts";
import { resultsIn } from "./_acp-stop-frames.ts";
import { answer, closeSession, conversationOf, held, inSession } from "./_acp-stop-scene.ts";
import { toolDone, toolInFlight } from "./_acp-stop-session-scene.ts";

/** The packaged launcher waits on the real clock: two seconds before it goes on. */
const TEST_TIMEOUT_MS = 60_000;
const DROP = "There was a network issue connecting to the server, please try again.";

setDefaultTimeout(TEST_TIMEOUT_MS);
afterAll(endSuite);

test("the packaged Desktop launcher goes on past a dropped call on another agy, without another user message", async () => {
  await inSession(async (session) => {
    const { world, conversationId } = session;
    await toolDone(session, await toolInFlight(session, "read-once"));
    await (await world.agy()).cue({ cue: "giveUp", message: DROP, canRetry: true });
    await held(session, "Continue the interrupted turn");
    expect(await conversationOf(session)).toBe(conversationId);
    expect(world.agyCount()).toBe(2);
    expect(resultsIn(world.frames)).toBe(0);
    await answer(session, "Finished the work.");
    expect(await closeSession(session)).toBe(0);
    const given = (await messagesGivenIn(world.root)).map((message) => message.text);
    expect(given.filter((text) => text.includes("Start the work."))).toHaveLength(1);
    expect(resultsIn(world.frames)).toBe(1);
    expect(JSON.stringify(world.frames)).not.toContain(DROP);
    expect(JSON.stringify(world.frames)).toContain("Finished the work.");
  });
});
