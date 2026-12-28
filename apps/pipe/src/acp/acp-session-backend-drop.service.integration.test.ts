import { afterAll, expect, setDefaultTimeout, test } from "bun:test";
import { messagesGivenIn } from "./_acp-fake-agy-control.adapter.ts";
import { endSuite } from "./_acp-job-probe.adapter.ts";
import { resultsIn } from "./_acp-stop-frames.ts";
import { answer, closeSession, conversationOf, held, inSession, turn, turnEnd } from "./_acp-stop-scene.ts";
import { agyDies, listedSchedules, toolDone, toolInFlight } from "./_acp-stop-session-scene.ts";
import { isJsonRecord } from "./acp-json.policy.ts";

/** The packaged launcher waits on the real clock: two seconds before it goes on. */
const TEST_TIMEOUT_MS = 60_000;
const QUOTA = "Individual quota reached. Resets in 55m9s.";
const TWO_PROCESSES = 2;
const TWO_RESULTS = 2;
/** What `agy` said of the two ways a call of its backend failed, and whether it said that the same may work later. */
const DROPS = [
  { message: "There was a network issue connecting to the server, please try again.", canRetry: true },
  {
    message:
      "agent executor error: generating and executing: A response attempt was discarded due to a generation error\nOutput retries exhausted after 4 attempts",
    canRetry: false,
  },
] as const;

setDefaultTimeout(TEST_TIMEOUT_MS);
afterAll(endSuite);

for (const drop of DROPS) {
  const [reason] = drop.message.split("\n");
  test(`the packaged Desktop launcher goes on past "${reason}" on another agy, without another user message`, async () => {
    await inSession(async (session) => {
      const { world, conversationId } = session;
      await toolDone(session, await toolInFlight(session, "read-once"));
      await (await world.agy()).cue({ cue: "giveUp", ...drop });
      await held(session, "Continue the interrupted turn");
      expect(await conversationOf(session)).toBe(conversationId);
      expect(world.agyCount()).toBe(TWO_PROCESSES);
      expect(resultsIn(world.frames)).toBe(0);
      await answer(session, "Finished the work.");
      expect(await closeSession(session)).toBe(0);
      const given = (await messagesGivenIn(world.root)).map((message) => message.text);
      expect(given.filter((text) => text.includes("Start the work."))).toHaveLength(1);
      expect(resultsIn(world.frames)).toBe(1);
      expect(JSON.stringify(world.frames)).not.toContain(reason);
      expect(JSON.stringify(world.frames)).toContain("Finished the work.");
    });
  });
}

test("a quota error after an MCP call and tool result on a running agy ends the turn at once, and the next turn runs", async () => {
  await inSession(async (session) => {
    const { world, conversationId } = session;
    expect(await listedSchedules(session)).toContain("No schedule is running.");
    await toolDone(session, await toolInFlight(session, "post-mcp-tool"));
    await (await world.agy()).cue({
      cue: "giveUp",
      message: QUOTA,
      canRetry: false,
      isKeptRunning: true,
    });
    await turnEnd(session, 0);
    const firstResult = JSON.stringify(
      world.frames.find((frame) => isJsonRecord(frame) && frame.type === "result"),
    );
    expect(firstResult).toContain('"is_error":true');
    expect(firstResult).toContain(QUOTA);
    expect(world.agyCount()).toBe(1);

    await turn(session, "Continue after quota reset.");
    expect(await conversationOf(session)).toBe(conversationId);
    expect(world.agyCount()).toBe(1);
    expect(resultsIn(world.frames)).toBe(TWO_RESULTS);

    await agyDies(session);
    expect(await closeSession(session)).toBe(0);
    expect(resultsIn(world.frames)).toBe(TWO_RESULTS);
    const quotaMentions = world.frames.filter((frame) => JSON.stringify(frame).includes(QUOTA));
    expect(quotaMentions).toHaveLength(1);
  });
});

test("a quota failure and exit after a tool result end once without replay on the next process", async () => {
  await inSession(async (session) => {
    const { world, conversationId } = session;
    await toolDone(session, await toolInFlight(session, "completed-call"));
    await (await world.agy()).cue({ cue: "giveUp", message: QUOTA, canRetry: true });
    await turnEnd(session, 0);
    expect(world.frames.filter((frame) => JSON.stringify(frame).includes(QUOTA))).toHaveLength(1);
    await turn(session, "New work after reset.");
    expect(await conversationOf(session)).toBe(conversationId);
    expect(await closeSession(session)).toBe(0);
    expect(resultsIn(world.frames)).toBe(TWO_RESULTS);
    const given = await messagesGivenIn(world.root);
    expect(given.filter(({ text }) => text.includes("Start the work."))).toHaveLength(1);
    expect(given.filter(({ text }) => text.includes("New work after reset."))).toHaveLength(1);
  });
});

test("an idle agy killed after reporting an open quota error neither repeats the quota text nor warns of a crash", async () => {
  await inSession(async (session) => {
    const { world, conversationId } = session;
    await toolDone(session, await toolInFlight(session, "tool-before-quota"));
    await (await world.agy()).cue({
      cue: "giveUp",
      message: QUOTA,
      canRetry: true,
      isKeptRunning: true,
    });
    await turnEnd(session, 0);
    await agyDies(session);
    await turn(session, "Message on the next agy.");
    expect(await conversationOf(session)).toBe(conversationId);
    expect(world.agyCount()).toBe(TWO_PROCESSES);
    expect(await closeSession(session)).toBe(0);
    expect(resultsIn(world.frames)).toBe(TWO_RESULTS);
    const quotaMentions = world.frames.filter((frame) => JSON.stringify(frame).includes(QUOTA));
    expect(quotaMentions).toHaveLength(1);
    expect(JSON.stringify(world.frames)).not.toContain("closed unexpectedly");
  });
});

test("the packaged Desktop launcher continues on the same agy when stream-json stays open after a tool drop", async () => {
  const [drop] = DROPS;
  await inSession(async (session) => {
    const { world, conversationId } = session;
    await toolDone(session, await toolInFlight(session, "read-open-pipe"));
    await (await world.agy()).cue({
      cue: "giveUp",
      message: drop.message,
      canRetry: drop.canRetry,
      isKeptRunning: true,
    });
    await held(session, "Continue the interrupted turn");
    expect(await conversationOf(session)).toBe(conversationId);
    expect(world.agyCount()).toBe(1);
    expect(resultsIn(world.frames)).toBe(0);
    await answer(session, "Recovered on the running agy.");
    expect(await closeSession(session)).toBe(0);
    expect(resultsIn(world.frames)).toBe(1);
    expect(JSON.stringify(world.frames)).toContain("Recovered on the running agy.");
  });
});
