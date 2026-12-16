import { afterAll, expect, setDefaultTimeout, test } from "bun:test";
import { endSuite } from "./_acp-job-probe.adapter.ts";
import { falseEnds, ranAtReply, toldOf } from "./_acp-stop-claims.ts";
import { announceSchedule, beatsAgain, endsByItself, gone, jobOf, startJob } from "./_acp-stop-commands.ts";
import { isSuccess, refusalIn, replyTo, resultsIn } from "./_acp-stop-frames.ts";
import { deafCommand, finishingCommand, plainCommand } from "./_acp-stop-jobs.ts";
import {
  answer,
  closeSession,
  control,
  held,
  heldPromptsOf,
  inSession,
  requestStop,
  say,
  stop,
  stopReply,
  turn,
} from "./_acp-stop-scene.ts";
import {
  ALLOW_ONCE,
  allowOnce,
  cancelsOf,
  listedSchedules,
  nameSubagent,
  promptsOf,
  schedule,
  spawnSubagent,
  stopOnceKnown,
  toolDone,
  toolInFlight,
} from "./_acp-stop-session-scene.ts";
import { stringField } from "./acp-json.policy.ts";

/*
 * The product check for Stop on a Gemini session in Claude Desktop (`acp-stop-product.integration.test.ts`), here
 * beside the session's other work: a subagent, the session's own schedules, a tool in flight, a permission, and
 * commands that end and fail by themselves. A Stop reaches the one thing it names, and the rest goes on.
 */

const TEST_TIMEOUT_MS = 60_000;
const SUBAGENT = "22222222-2222-4222-8222-222222222222";
const REVIEW = "Review the changes";
/** Long enough that a schedule made with it never fires within a test. */
const NEVER_SECONDS = 3600;
const SOON_SECONDS = 3;
const FAILURE_CODE = 3;

setDefaultTimeout(TEST_TIMEOUT_MS);
afterAll(endSuite);

test("Stop of a subagent whose conversation is not known yet waits for it, cancels that one alone, and tells no end", async () => {
  await inSession(async (session) => {
    const neighbour = await startJob(session, { name: "neighbour", command: plainCommand(session.world) });
    const row = await spawnSubagent(session, { callId: "sub-1", prompt: REVIEW });
    const cancelsBefore = await cancelsOf(session);

    // Stop is pressed before `agy` has named the subagent's conversation; a second control is answered after it.
    const requestId = requestStop(session, row);
    await control(session, { subtype: "mcp_status" });
    expect(isSuccess(replyTo(session.world.frames, requestId))).toBe(false);
    expect(toldOf(session, row)).toEqual([]);
    expect(await cancelsOf(session)).toEqual(cancelsBefore);

    await nameSubagent(session, { callId: "sub-1", conversationId: SUBAGENT, prompt: REVIEW });
    const reply = await stopOnceKnown(session, { row, requestId });
    // The cancel was asked of `agy`: the subagent's end is `agy`'s to tell, and has not been told.
    expect(reply.kind).toBe("requested");
    expect(await cancelsOf(session)).toEqual([...cancelsBefore, SUBAGENT]);
    expect(toldOf(session, row)).toEqual([]);
    expect(await heldPromptsOf(session)).toHaveLength(1);
    await beatsAgain(session, neighbour.job);

    await answer(session, "The reviewer was asked to stop.");
    await turn(session, "What is still running?");
    expect(toldOf(session, neighbour.row)).toEqual([]);
    expect(await closeSession(session)).toBe(0);
    expect(toldOf(session, row).length).toBeLessThanOrEqual(1);
    expect(falseEnds(session)).toEqual([]);
  });
});

test("Stop of one schedule cancels that one alone, the other still fires, and agy's own schedule tool is refused", async () => {
  await inSession(async (session) => {
    // `agy`'s native schedule is refused by the session's hook, which names the tool to use instead.
    const verdict = await announceSchedule(session, jobOf(session, { name: "native", command: "" }));
    expect(verdict.decision).toBe("deny");
    expect(stringField(verdict, "reason") ?? "").toContain("seatd_owned_schedules");

    const cancelled = await schedule(session, { prompt: "Check the build.", delaySeconds: SOON_SECONDS });
    const kept = await schedule(session, { prompt: "Check the deploy.", delaySeconds: SOON_SECONDS });
    expect((await stop(session, cancelled)).kind).toBe("stopped");
    expect(toldOf(session, cancelled)).toEqual(["stopped"]);
    const listed = await listedSchedules(session);
    expect(listed).toContain(kept);
    expect(listed).not.toContain(cancelled);
    await answer(session, "One wakeup is set.");

    // The kept schedule fires and wakes `agy`; the cancelled one, set first for the same delay, never does.
    await held(session, kept);
    expect((await promptsOf(session)).filter((prompt) => prompt.includes(cancelled))).toEqual([]);
    await answer(session, "The deploy is fine.");

    await turn(session, "Anything else set?");
    expect(await closeSession(session)).toBe(0);
    expect(toldOf(session, cancelled)).toEqual(["stopped"]);
    expect(toldOf(session, kept)).not.toContain("stopped");
    expect(toldOf(session, kept).length).toBeLessThanOrEqual(1);
  });
});

test("with a command, a schedule, a subagent and a tool in flight, Stop of the one command touches nothing else", async () => {
  await inSession(async (session) => {
    const target = await startJob(session, { name: "target", command: plainCommand(session.world) });
    const neighbour = await startJob(session, { name: "neighbour", command: plainCommand(session.world) });
    const wakeup = await schedule(session, { prompt: "Look again tomorrow.", delaySeconds: NEVER_SECONDS });
    const reviewer = await spawnSubagent(session, { callId: "sub-1", prompt: REVIEW });
    await nameSubagent(session, { callId: "sub-1", conversationId: SUBAGENT, prompt: REVIEW });
    await toolInFlight(session, "call-read");
    const cancelsBefore = await cancelsOf(session);

    expect(refusalIn(await stop(session, target.row))).toBe("");
    await gone(session, target.job);

    await beatsAgain(session, neighbour.job);
    expect(await listedSchedules(session)).toContain(wakeup);
    expect(await cancelsOf(session)).toEqual(cancelsBefore);
    expect(await heldPromptsOf(session)).toHaveLength(1);
    await toolDone(session, "call-read");
    await answer(session, "One command was stopped.");
    expect(resultsIn(session.world.frames)).toBe(1);
    expect([neighbour.row, wakeup, reviewer].flatMap((row) => toldOf(session, row))).toEqual([]);
    await turn(session, "What is still running?");
    expect(await closeSession(session)).toBe(0);
    expect(toldOf(session, target.row)).toEqual(["stopped"]);
    expect(falseEnds(session)).toEqual([]);
  });
});

test("after a Stop that did not end its command, permissions, a failure's and an end's report and the next Stop all work", async () => {
  await inSession(async (session) => {
    const { world } = session;
    const deaf = await startJob(session, { name: "deaf", command: deafCommand(world) });
    const failing = await startJob(session, {
      name: "failing",
      command: finishingCommand(world, FAILURE_CODE),
    });
    const ending = await startJob(session, { name: "ending", command: finishingCommand(world) });
    const plain = await startJob(session, { name: "plain", command: plainCommand(world) });
    await answer(session, "Four are running.");

    // A Stop that does not end its command: the command runs on through the signal, or was never signalled.
    const requestId = requestStop(session, deaf.row);
    const unended = await stopReply(session, requestId);
    expect(ranAtReply(session, { requestId, job: deaf.job }) && unended.kind === "stopped").toBe(false);

    // The session still asks the person's leave and takes the answer.
    await say(session, "Check the tree.");
    expect(await allowOnce(session, "call-git")).toContain(ALLOW_ONCE);
    await answer(session, "The tree is clean.");

    // A command that fails by itself is told as failed, and one that ends well as completed, each once.
    await endsByItself(session, failing, { result: `Command exited with code ${FAILURE_CODE}.` });
    await endsByItself(session, ending);
    await turn(session, "What is left?");
    expect([toldOf(session, failing.row), toldOf(session, ending.row)]).toEqual([["failed"], ["completed"]]);

    // And the next Stop ends its own command.
    expect(refusalIn(await stop(session, plain.row))).toBe("");
    await gone(session, plain.job);
    await turn(session, "And now?");
    expect(await closeSession(session)).toBe(0);
    expect(toldOf(session, plain.row)).toEqual(["stopped"]);
    expect([toldOf(session, failing.row), toldOf(session, ending.row)]).toEqual([["failed"], ["completed"]]);
    expect(falseEnds(session)).toEqual([]);
  });
});
