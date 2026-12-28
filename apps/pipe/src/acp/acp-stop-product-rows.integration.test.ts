import { afterAll, expect, setDefaultTimeout, test } from "bun:test";
import { endSuite } from "./_acp-job-probe.adapter.ts";
import { falseEnds, runningRowFaults, toldOf } from "./_acp-stop-claims.ts";
import {
  announce,
  beatsAgain,
  endsByItself,
  gone,
  isRunning,
  jobOf,
  launch,
  report,
  reportFailed,
  reportFinishedAgain,
  startJob,
  tellLeftRunning,
} from "./_acp-stop-commands.ts";
import { endsFrom, refusalIn, resultsIn, rowsOf, unmadeIn } from "./_acp-stop-frames.ts";
import { finishingCommand, plainCommand } from "./_acp-stop-jobs.ts";
import {
  answer,
  closeSession,
  control,
  heldPromptsOf,
  inSession,
  rowEnded,
  say,
  stop,
  turn,
  turnEnd,
} from "./_acp-stop-scene.ts";

/*
 * The product check for Stop on a Gemini session in Claude Desktop (`acp-stop-product.integration.test.ts`), here
 * for what a task's row is told: an end exactly once and never before the command has ended, whatever `agy` says
 * late, twice or vaguely, whatever id it uses again, and whether the turn is open, ended or interrupted.
 */

const TEST_TIMEOUT_MS = 180_000;
/** The exit code of a command a terminate signal ended. */
const TERMINATED = 143;

setDefaultTimeout(TEST_TIMEOUT_MS);
afterAll(endSuite);

test("a Stop of a row that has ended, or of one Desktop was never shown, reaches nothing that runs", async () => {
  await inSession(async (session) => {
    const ended = await startJob(session, { name: "ended", command: finishingCommand(session.world) });
    const neighbour = await startJob(session, { name: "neighbour", command: plainCommand(session.world) });
    await answer(session, "Both are running.");
    await endsByItself(session, ended);

    // The row is over, and the other was never a row: a Stop of either is about nothing that runs.
    expect((await stop(session, ended.row)).kind).toBe("gone");
    expect((await stop(session, `acp-task-${crypto.randomUUID()}`)).kind).toBe("gone");
    await beatsAgain(session, neighbour.job);

    // A command started after is none of the ended row's business, though it runs the same line.
    await say(session, "Run it again.");
    const later = await startJob(session, { name: "later", command: finishingCommand(session.world) });
    await answer(session, "It is running again.");
    expect((await stop(session, ended.row)).kind).toBe("gone");
    await beatsAgain(session, neighbour.job);
    expect(isRunning(later.job)).toBe(true);
    expect(runningRowFaults(session, later)).toEqual([]);
    expect(runningRowFaults(session, neighbour)).toEqual([]);
    expect(await closeSession(session)).toBe(0);
    expect(toldOf(session, ended.row)).toEqual(["completed"]);
    expect(falseEnds(session)).toEqual([]);
  });
});

test("a command run under a call id an ended command used is a task of its own, and neither's end lands on the other", async () => {
  await inSession(async (session) => {
    const { frames } = session.world;
    const callId = "call-again";
    const ended = await startJob(session, {
      name: "ended",
      callId,
      command: finishingCommand(session.world),
    });
    await answer(session, "It is running.");
    await endsByItself(session, ended);
    const earlier = { from: frames.length, rows: [...rowsOf(frames, callId), ended.row] };

    // `agy` uses the call's id again for another command.
    await say(session, "Run it again.");
    const again = jobOf(session, { name: "again", callId, command: plainCommand(session.world) });
    await announce(session, again);
    await launch(session, again);
    await tellLeftRunning(session, again);
    const marker = await startJob(session, { name: "marker", command: finishingCommand(session.world) });
    await answer(session, "It is running again.");
    // By the turn's end Desktop has a row for the new task: a command that runs is never left without one.
    const againRows = rowsOf(frames, again.taskId);
    expect(againRows).toHaveLength(1);
    const row = againRows.at(-1) ?? "";

    // `agy` tells the earlier command's end once more. Once the marker's later end is told, that word has been
    // read: it is not the new command's, which runs on with its row.
    await reportFinishedAgain(session, ended.job);
    await endsByItself(session, marker);
    expect(runningRowFaults(session, { job: again, row })).toEqual([]);

    // The old row still names nothing that runs, and does not reach the command that took its call's id.
    expect((await stop(session, ended.row)).kind).toBe("gone");
    await beatsAgain(session, again);
    expect(unmadeIn(await stop(session, row))).toBe("");
    await gone(session, again);
    await turn(session, "What is left?");
    expect(await closeSession(session)).toBe(0);
    // The earlier command's end stays the one it was told, and the new one's Stop is told of its own row alone.
    expect(toldOf(session, ended.row)).toEqual(["completed"]);
    expect(endsFrom(frames, earlier)).not.toContain("stopped");
    expect(toldOf(session, row)).toEqual(["stopped"]);
    expect(falseEnds(session)).toEqual([]);
  });
});

test("a task's word that tells no end does not close the row of a command that still runs", async () => {
  await inSession(async (session) => {
    const active = await startJob(session, { name: "active", command: plainCommand(session.world) });
    const marker = await startJob(session, { name: "marker", command: finishingCommand(session.world) });
    await answer(session, "Both are running.");

    // The running task sends word of its progress: no end is told in it.
    await report(session, { job: active.job, text: "Still compiling: 40% of the modules are built." });
    // A second task ends and `agy` says so after: once that end is told, the progress before it has been read.
    await endsByItself(session, marker);

    await beatsAgain(session, active.job);
    expect(toldOf(session, active.row)).toEqual([]);
    await turn(session, "How far is it?");
    expect(runningRowFaults(session, active)).toEqual([]);
    expect(await closeSession(session)).toBe(0);
    expect(falseEnds(session)).toEqual([]);
  });
});

test("an end told twice, and word that comes after a Stop, add no second end and bring no row back", async () => {
  await inSession(async (session) => {
    const finished = await startJob(session, { name: "finished", command: finishingCommand(session.world) });
    const target = await startJob(session, { name: "target", command: plainCommand(session.world) });
    await answer(session, "Both are running.");

    // One command ends by itself, and `agy` says so once more and repeats that it left the call running.
    await endsByItself(session, finished);
    await reportFinishedAgain(session, finished.job);
    await say(session, "And now?");
    await tellLeftRunning(session, finished.job);
    await answer(session, "One is done.");
    expect(toldOf(session, finished.row)).toEqual(["completed"]);
    expect(rowsOf(session.world.frames, finished.job.taskId)).toHaveLength(1);

    // The other is stopped, and `agy` has word of its end after Desktop was told.
    expect(refusalIn(await stop(session, target.row))).toBe("");
    await gone(session, target.job);
    await rowEnded(session, target.row);
    await reportFinishedAgain(session, target.job);
    await say(session, "And the other?");
    await tellLeftRunning(session, target.job);
    await answer(session, "Both are done.");
    expect(await closeSession(session)).toBe(0);
    expect(toldOf(session, target.row)).toEqual(["stopped"]);
    expect(toldOf(session, finished.row)).toEqual(["completed"]);
    expect(rowsOf(session.world.frames, target.job.taskId)).toHaveLength(1);
    expect(falseEnds(session)).toEqual([]);
  });
});

test("Stop pressed while the turn is still open ends the task, and the turn goes on to its own end, once", async () => {
  await inSession(async (session) => {
    const target = await startJob(session, { name: "target", command: plainCommand(session.world) });
    const neighbour = await startJob(session, { name: "neighbour", command: plainCommand(session.world) });

    // `agy` still holds the person's message open as Stop is pressed.
    expect(refusalIn(await stop(session, target.row))).toBe("");
    await gone(session, target.job);
    await beatsAgain(session, neighbour.job);
    // The turn was not interrupted for it: `agy` still holds the message.
    expect(await heldPromptsOf(session)).toHaveLength(1);
    expect(resultsIn(session.world.frames)).toBe(0);

    await answer(session, "One was stopped.");
    expect(resultsIn(session.world.frames)).toBe(1);
    await turn(session, "And the other?");
    expect(toldOf(session, neighbour.row)).toEqual([]);
    expect(await closeSession(session)).toBe(0);
    expect(toldOf(session, target.row)).toEqual(["stopped"]);
    expect(falseEnds(session)).toEqual([]);
  });
});

test("an interrupt ends the turn and the command it waits for, and tells no end of one that still runs", async () => {
  await inSession(async (session) => {
    // The command runs, and `agy` still waits for it when the person interrupts the turn.
    const running = jobOf(session, { name: "running", command: plainCommand(session.world) });
    await announce(session, running);
    await launch(session, running);

    const before = resultsIn(session.world.frames);
    await control(session, { subtype: "interrupt" });
    await turnEnd(session, before);

    await gone(session, running);
    await reportFailed(session, running, TERMINATED);
    await turn(session, "Is it still running?");
    expect(await closeSession(session)).toBe(0);
    expect(falseEnds(session)).toEqual([]);
  });
});

test("an interrupt beside a command left in the background ends the command the turn waits for alone", async () => {
  await inSession(async (session) => {
    const left = await startJob(session, { name: "left", command: plainCommand(session.world) });
    const running = jobOf(session, { name: "running", command: plainCommand(session.world) });
    await announce(session, running);
    await launch(session, running);

    const before = resultsIn(session.world.frames);
    await control(session, { subtype: "interrupt" });
    await turnEnd(session, before);

    await gone(session, running);
    await reportFailed(session, running, TERMINATED);
    await beatsAgain(session, left.job);
    await turn(session, "Is the other still running?");
    await beatsAgain(session, left.job);
    expect(runningRowFaults(session, left)).toEqual([]);
    expect(await closeSession(session)).toBe(0);
    expect(falseEnds(session)).toEqual([]);
  });
});
