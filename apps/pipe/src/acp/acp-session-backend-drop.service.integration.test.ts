import { afterAll, expect, setDefaultTimeout, test } from "bun:test";
import { endSuite } from "./_acp-job-probe.adapter.ts";
import { resultsIn } from "./_acp-stop-frames.ts";
import { answer, closeSession, conversationOf, emit, held, inSession } from "./_acp-stop-scene.ts";
import { promptsOf, toolDone, toolInFlight } from "./_acp-stop-session-scene.ts";

/** The packaged launcher waits on the real clock: two seconds before it goes on, and up to one at a bare finish. */
const TEST_TIMEOUT_MS = 60_000;

setDefaultTimeout(TEST_TIMEOUT_MS);
afterAll(endSuite);

test("the packaged Desktop launcher continues after agy's backend 404 without another user message", async () => {
  await inSession(async (session) => {
    const { world, conversationId } = session;
    const agy = await world.agy();
    await toolInFlight(session, "read-once");
    await toolDone(session, "read-once");
    const text = "\n⚠ NOT_FOUND (code 404): Requested entity was not found.\n";
    await emit(session, { sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
    await agy.cue({ cue: "endPrompt", stopReason: "end_turn" });
    await held(session, "Continue the interrupted turn");
    expect(await conversationOf(session)).toBe(conversationId);
    expect(world.agyCount()).toBe(1);
    expect(resultsIn(world.frames)).toBe(0);
    expect((await promptsOf(session)).filter((prompt) => prompt.includes("Start the work."))).toHaveLength(1);
    await answer(session, "Finished the work.");
    expect(await closeSession(session)).toBe(0);
    expect(resultsIn(world.frames)).toBe(1);
    expect(JSON.stringify(world.frames)).not.toContain("NOT_FOUND");
    expect(JSON.stringify(world.frames)).toContain("Finished the work.");
  });
});
