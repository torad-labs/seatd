import { afterAll, expect, setDefaultTimeout, test } from "bun:test";
import { endSuite } from "./_acp-job-probe.adapter.ts";
import { falseEnds, runningRowFaults, toldOf } from "./_acp-stop-claims.ts";
import {
  announce,
  beatsAgain,
  callBegun,
  endsByItself,
  gone,
  isRunning,
  jobOf,
  launch,
  report,
  reportFinished,
  reportRunning,
  startJob,
  tellCallBegun,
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
import { cancelsOf } from "./_acp-stop-session-scene.ts";

/*
 * The product check for Stop on a Gemini session in Claude Desktop (`acp-stop-product.integration.test.ts`), here
 * for what a task's row is told: an end exactly once and never before the command has ended, whatever `agy` says
 * late, twice or vaguely, whatever id it uses again, and whether the turn is open, ended or interrupted.
 */

const TEST_TIMEOUT_MS = 60_000;

setDefaultTimeout(TEST_TIMEOUT_MS);
afterAll(endSuite);

test("of two alike commands whose tasks agy tells in its transcript alone, last first, Stop ends the one pressed", async () => {
  await inSession(async (session) => {
    // The transcript is read from the first turn's end on.
    await answer(session, "Ready.");
    await say(session, "Run both.");
    const command = plainCommand(session.world);
    const first = jobOf(session, { name: "first", command });
    const second = jobOf(session, { name: "second", command });
    await announce(session, first);
    await announce(session, second);
    await callBegun(session, first);
    await callBegun(session, second);
    await launch(session, second);
    await launch(session, first);
    // `agy` leaves both calls unanswered over ACP and writes each task in its transcript.
    await reportRunning(session, second);
    await reportRunning(session, first);
    await answer(session, "Both are running.");
    const firstRows = rowsOf(session.world.frames, first.taskId);
    const secondRows = rowsOf(session.world.frames, second.taskId);
    expect([firstRows.length, secondRows.length]).toEqual([1, 1]);

    expect(unmadeIn(await stop(session, firstRows.at(-1) ?? ""))).toBe("");
    await gone(session, first);
    await beatsAgain(session, second);
    await turn(session, "What is still running?");
    expect(toldOf(session, secondRows.at(-1) ?? "")).toEqual([]);
    expect(await closeSession(session)).toBe(0);
    expect(toldOf(session, firstRows.at(-1) ?? "")).toEqual(["stopped"]);
    expect(falseEnds(session)).toEqual([]);
  });
});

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
    await tellCallBegun(session, again);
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
    await reportFinished(session, ended.job);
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
    await report(session, { job: active.job, content: "Still compiling: 40% of the modules are built." });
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

    // One command ends by itself, and `agy` says so twice and repeats that it left the call running.
    await endsByItself(session, finished);
    await reportFinished(session, finished.job);
    await say(session, "And now?");
    await tellLeftRunning(session, finished.job);
    await answer(session, "One is done.");
    expect(toldOf(session, finished.row)).toEqual(["completed"]);
    expect(rowsOf(session.world.frames, finished.job.taskId)).toHaveLength(1);

    // The other is stopped, and `agy`'s word of its end comes after Desktop was told.
    expect(refusalIn(await stop(session, target.row))).toBe("");
    await gone(session, target.job);
    await rowEnded(session, target.row);
    await reportFinished(session, target.job, { result: "Command exited with code 143." });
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
    const cancelsBefore = await cancelsOf(session);
    expect(refusalIn(await stop(session, target.row))).toBe("");
    await gone(session, target.job);
    await beatsAgain(session, neighbour.job);
    // The turn was not interrupted for it: `agy` still holds the message, and was not asked to cancel anything.
    expect(await heldPromptsOf(session)).toHaveLength(1);
    expect(await cancelsOf(session)).toEqual(cancelsBefore);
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

test("an interrupt of the turn does not call a command that still runs stopped", async () => {
  await inSession(async (session) => {
    // The command runs, and `agy` has not yet answered its call when the person interrupts the turn.
    const running = jobOf(session, { name: "running", command: plainCommand(session.world) });
    await announce(session, running);
    await callBegun(session, running);
    await launch(session, running);

    const before = resultsIn(session.world.frames);
    await control(session, { subtype: "interrupt" });
    await turnEnd(session, before);

    await beatsAgain(session, running);
    expect(falseEnds(session)).toEqual([]);
    await turn(session, "Is it still running?");
    await beatsAgain(session, running);
    expect(await closeSession(session)).toBe(0);
    expect(falseEnds(session)).toEqual([]);
  });
});
