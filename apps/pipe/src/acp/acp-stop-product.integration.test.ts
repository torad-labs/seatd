import { afterAll, expect, setDefaultTimeout, test } from "bun:test";
import { endSuite } from "./_acp-job-probe.adapter.ts";
import { falseEnds, leaderlessFaults, ranAtReply, runningRowFaults, toldOf } from "./_acp-stop-claims.ts";
import {
  announce,
  beatsAgain,
  callBegun,
  gone,
  isRunning,
  jobOf,
  launch,
  leftRunning,
  letGo,
  reportFinished,
  shellReaped,
  startJob,
  tookSignal,
} from "./_acp-stop-commands.ts";
import { endAfter, refusalIn, rowsOf } from "./_acp-stop-frames.ts";
import {
  deafCommand,
  finishingCommand,
  lateCommand,
  orphaningCommand,
  plainCommand,
} from "./_acp-stop-jobs.ts";
import {
  answer,
  closeSession,
  inSession,
  requestStop,
  rowEnded,
  stop,
  stopReply,
  turn,
} from "./_acp-stop-scene.ts";

/*
 * The product check for Stop on a Gemini session in Claude Desktop: a person stops exactly one background task. The
 * packaged `seatd-pipe` is started as Desktop starts it and given Desktop's own lines; behind it runs the production
 * translator with its launch witness, hook and shims; and the provider is a stand-in `agy` that starts real shell
 * jobs and never signals one (`_acp-product-world.adapter.ts`, `_acp-fake-agy.adapter.ts`). What a Stop did is read
 * from the operating system (`_acp-job-probe.adapter.ts`), and what Desktop was told from the frames it was sent:
 * the two must agree, and neither is taken on the other's word.
 *
 * This file holds what one Stop does to one command. What a row is told is in
 * `acp-stop-product-rows.integration.test.ts`, the session's other work in
 * `acp-stop-product-session.integration.test.ts`, and its changes of connection in
 * `acp-stop-product-connection.integration.test.ts`.
 */

const TEST_TIMEOUT_MS = 60_000;
/** What a command that fails by itself exits with. */
const FAILED_CODE = 3;

setDefaultTimeout(TEST_TIMEOUT_MS);
afterAll(endSuite);

test("of two alike commands started in reverse order, Stop pressed twice on one ends that one alone, once", async () => {
  await inSession(async (session) => {
    const command = plainCommand(session.world);
    const first = jobOf(session, { name: "first", command });
    const second = jobOf(session, { name: "second", command });
    // Announced first to last, started and reported last to first: nothing of their order tells them apart.
    await announce(session, first);
    await announce(session, second);
    await callBegun(session, first);
    await callBegun(session, second);
    await launch(session, second);
    await launch(session, first);
    const secondRow = await leftRunning(session, second);
    const firstRow = await leftRunning(session, first);
    await answer(session, "Both are running.");

    const pressed = requestStop(session, firstRow);
    const pressedAgain = requestStop(session, firstRow);
    const reply = await stopReply(session, pressed);
    const replyAgain = await stopReply(session, pressedAgain);
    expect(refusalIn(reply)).toBe("");
    await gone(session, first);
    await beatsAgain(session, second);
    expect(refusalIn(replyAgain)).toBe("");

    await turn(session, "What is still running?");
    expect(isRunning(second)).toBe(true);
    expect(toldOf(session, secondRow)).toEqual([]);
    expect(await closeSession(session)).toBe(0);
    expect(toldOf(session, firstRow)).toEqual(["stopped"]);
    expect(falseEnds(session)).toEqual([]);
  });
});

test("a command that ends late after its signal is not called stopped before it has ended", async () => {
  await inSession(async (session) => {
    const late = await startJob(session, { name: "late", command: lateCommand(session.world) });
    await answer(session, "It is running.");

    const requestId = requestStop(session, late.row);
    const reply = await stopReply(session, requestId);
    expect(refusalIn(reply)).toBe("");
    // The signal reached the job itself, by the job's own word, and it is still on its way out.
    await tookSignal(session, late.job);
    expect(ranAtReply(session, { requestId, job: late.job }) && reply.kind === "stopped").toBe(false);
    await letGo(session, late.job);
    await gone(session, late.job);
    await rowEnded(session, late.row);

    await turn(session, "Did it stop?");
    expect(await closeSession(session)).toBe(0);
    expect(toldOf(session, late.row)).toEqual(["stopped"]);
    expect(falseEnds(session)).toEqual([]);
  });
});

test("a command that runs on through its signal is never called stopped while it runs, and its row stays", async () => {
  await inSession(async (session) => {
    const deaf = await startJob(session, { name: "deaf", command: deafCommand(session.world) });
    await answer(session, "It is running.");

    const requestId = requestStop(session, deaf.row);
    const reply = await stopReply(session, requestId);
    expect(refusalIn(reply)).toBe("");
    // The Stop was made on this very job: it was sent its signal, by its own word, or its group was ended outright.
    await tookSignal(session, deaf.job);
    expect(ranAtReply(session, { requestId, job: deaf.job }) && reply.kind === "stopped").toBe(false);
    await turn(session, "Is it still there?");
    // While it runs on, Desktop still lists its row and has told it no end, and a Stop of it is about a command
    // that runs.
    expect(runningRowFaults(session, deaf)).toEqual([]);
    const again = await stop(session, deaf.row);
    expect(isRunning(deaf.job) && again.kind === "gone").toBe(false);
    expect(await closeSession(session)).toBe(0);
    expect(falseEnds(session)).toEqual([]);
    expect(toldOf(session, deaf.row).length).toBeLessThanOrEqual(1);
  });
});

test("a command whose shell has left while its child runs on is stopped by its group or refused as unverified, never called gone", async () => {
  await inSession(async (session) => {
    const orphaning = await startJob(session, {
      name: "orphaning",
      command: orphaningCommand(session.world),
    });
    await answer(session, "It is running.");
    // The shell `agy` started has exited and been reaped; what it started still runs in its group.
    await shellReaped(session, orphaning.job);
    expect(isRunning(orphaning.job)).toBe(true);

    // Stopped as the group it is, or refused with nothing signalled and its row left as it was.
    const requestId = requestStop(session, orphaning.row);
    const reply = await stopReply(session, requestId);
    expect(await leaderlessFaults(session, { ...orphaning, requestId, reply })).toEqual([]);
    await turn(session, "Did it stop?");
    expect(await closeSession(session)).toBe(0);
    expect(falseEnds(session)).toEqual([]);
  });
});

test("a command that ends by itself as Stop is pressed is told its end once, and its neighbour runs on", async () => {
  await inSession(async (session) => {
    const racing = await startJob(session, { name: "racing", command: finishingCommand(session.world) });
    const neighbour = await startJob(session, { name: "neighbour", command: plainCommand(session.world) });
    await answer(session, "Both are running.");

    // The job is let go and Stop pressed in one breath: either may reach it first.
    await letGo(session, racing.job);
    const reply = await stop(session, racing.row);
    expect(refusalIn(reply)).toBe("");
    await gone(session, racing.job);
    // `agy` reports the exit it reaped, as it does for every command it left running.
    await reportFinished(session, racing.job);
    await rowEnded(session, racing.row);
    await beatsAgain(session, neighbour.job);

    await turn(session, "What happened?");
    expect(toldOf(session, neighbour.row)).toEqual([]);
    expect(await closeSession(session)).toBe(0);
    // A Stop that found it already over leaves it its own end; one that was made on it reads stopped.
    expect(toldOf(session, racing.row)).toEqual([endAfter(reply, "completed")]);
    expect(falseEnds(session)).toEqual([]);
  });
});

test("a command that had ended by itself before Stop was pressed keeps its own end, and is not called stopped", async () => {
  await inSession(async (session) => {
    const command = finishingCommand(session.world, FAILED_CODE);
    const failing = await startJob(session, { name: "failing", command });
    const neighbour = await startJob(session, { name: "neighbour", command: plainCommand(session.world) });
    await answer(session, "Both are running.");

    // The command fails by itself, and `agy` has not said so yet when Stop is pressed on its row.
    await letGo(session, failing.job);
    await gone(session, failing.job);
    const reply = await stop(session, failing.row);
    expect(refusalIn(reply)).toBe("");
    expect(reply.kind).not.toBe("stopped");
    await reportFinished(session, failing.job, { result: `Command exited with code ${FAILED_CODE}.` });
    await rowEnded(session, failing.row);
    await beatsAgain(session, neighbour.job);

    await turn(session, "What happened?");
    expect(toldOf(session, neighbour.row)).toEqual([]);
    expect(await closeSession(session)).toBe(0);
    expect(toldOf(session, failing.row)).toEqual(["failed"]);
    expect(falseEnds(session)).toEqual([]);
  });
});

test("a command with no binding is refused with the reason and signalled nothing; of two calls announced as one task, Stop on the task's row ends the call it was told for alone", async () => {
  await inSession(async (session) => {
    const command = plainCommand(session.world);
    // A backend that ignores the hook's command line: the shell runs unmarked, so no launch is recorded for it.
    const unbound = jobOf(session, { name: "unbound", command });
    await announce(session, unbound);
    await callBegun(session, unbound);
    await launch(session, unbound, { isUnmarked: true });
    const unboundRow = await leftRunning(session, unbound);
    // Two calls announced at one step: the task that step makes is the first's, and the second owns a name of its own.
    const claimant = jobOf(session, { name: "claimant", command });
    const rival = jobOf(session, { name: "rival", command, step: claimant.step });
    await announce(session, claimant);
    await announce(session, rival);
    await callBegun(session, claimant);
    await callBegun(session, rival);
    await launch(session, claimant);
    await launch(session, rival);
    const sharedRow = await leftRunning(session, claimant);
    await answer(session, "Three are running.");

    const replies = [await stop(session, unboundRow), await stop(session, sharedRow)];
    expect(replies.map((reply) => reply.kind)).toEqual(["refused", "stopped"]);
    await gone(session, claimant);
    await turn(session, "Are the others still there?");
    await beatsAgain(session, unbound);
    await beatsAgain(session, rival);
    expect(runningRowFaults(session, { job: unbound, row: unboundRow })).toEqual([]);
    expect(isRunning(rival)).toBe(true);
    expect(rowsOf(session.world.frames, rival.callId).flatMap((row) => toldOf(session, row))).toEqual([]);
    expect(await closeSession(session)).toBe(0);
    expect(toldOf(session, sharedRow)).toEqual(["stopped"]);
    expect(falseEnds(session)).toEqual([]);
  });
});
