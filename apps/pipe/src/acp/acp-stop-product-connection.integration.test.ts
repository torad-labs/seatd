import { afterAll, expect, setDefaultTimeout, test } from "bun:test";
import { endSuite } from "./_acp-job-probe.adapter.ts";
import { type End, endEach } from "./_acp-owned-processes.ts";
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
  heldPromptsOf,
  inSession,
  openSession,
  requestControl,
  rowEnded,
  say,
  stop,
  turn,
} from "./_acp-stop-scene.ts";
import { agyDies, behindLauncher, clear, outliving } from "./_acp-stop-session-scene.ts";
import { recordField } from "./acp-json.policy.ts";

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

test("Wait preserves work and accepts messages while a model and effort change are pending until idle", async () => {
  await inSession(async (session) => {
    const command = notingCommand(session.world);
    const left = await startJob(session, { name: "left", command });
    await answer(session, "It is running.");

    const agys = session.world.agyCount();
    const picked = { subtype: "set_model", model: OTHER_MODEL };
    session.changePick = "Wait";
    const modelRequest = requestControl(session, picked);
    const first = await control(session, { subtype: "get_settings" });
    expect(recordField(recordField(first, "response"), "response")?.pending).toEqual([
      `model ${OTHER_MODEL}`,
    ]);
    expect(replyTo(session.world.frames, modelRequest)).toBeUndefined();
    await turn(session, "Is it still running?");
    expect(session.world.agyCount()).toBe(agys);
    expect(await conversationOf(session)).toBe(session.conversationId);
    expect(await unaskedFaults(session, left.job)).toEqual([]);
    expect(runningRowFaults(session, left)).toEqual([]);

    const eased = { subtype: "apply_flag_settings", settings: { effortLevel: "low" } };
    const effortRequest = requestControl(session, eased);
    const both = await control(session, { subtype: "get_settings" });
    expect(recordField(recordField(both, "response"), "response")?.pending).toEqual([
      `model ${OTHER_MODEL}`,
      "effort low",
    ]);
    expect(replyTo(session.world.frames, effortRequest)).toBeUndefined();
    await turn(session, "And now?");
    expect(session.world.agyCount()).toBe(agys);
    expect(await unaskedFaults(session, left.job)).toEqual([]);

    // Both jobs stay with one process and Stop still targets the first.
    await say(session, "Run it once more.");
    const after = await startJob(session, { name: "after", command });
    await answer(session, "It is running.");
    expect(unmadeIn(await stop(session, left.row))).toBe("");
    await gone(session, left.job);
    await rowEnded(session, left.row);
    expect(toldOf(session, left.row)).toEqual(["stopped"]);
    expect(await unaskedFaults(session, after.job)).toEqual([]);
    expect(runningRowFaults(session, after)).toEqual([]);
    expect(unmadeIn(await stop(session, after.row))).toBe("");
    await gone(session, after.job);
    await rowEnded(session, after.row);
    await (await session.world.agy()).cue({ cue: "endTurn" });
    expect(isSuccess(await controlReply(session, modelRequest))).toBe(true);
    expect(isSuccess(await controlReply(session, effortRequest))).toBe(true);
    expect(await closeSession(session)).toBe(0);
    expect(falseEnds(session)).toEqual([]);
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
