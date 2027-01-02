import { afterAll, expect, setDefaultTimeout, test } from "bun:test";
import { messagesGivenIn } from "./_acp-fake-agy-control.adapter.ts";
import { endSuite } from "./_acp-job-probe.adapter.ts";
import { accountCarried, falseEnds, toldOf } from "./_acp-stop-claims.ts";
import {
  announce,
  endsByItself,
  gone,
  jobOf,
  launch,
  letGo,
  reportFailed,
  reportFinishedAgain,
  startJob,
} from "./_acp-stop-commands.ts";
import { isEndOf, isRowShown, listedRowsOf, refusalIn, rowsOf } from "./_acp-stop-frames.ts";
import { finishingCommand, notingCommand, plainCommand } from "./_acp-stop-jobs.ts";
import { answer, control, inSession, rowEnded, type Session, say, stop, turn } from "./_acp-stop-scene.ts";
import { agyDies } from "./_acp-stop-session-scene.ts";
import { transcriptOf } from "./_acp-stop-transcript.ts";
import type { JsonRecord } from "./acp.types.ts";
import { arrayField, isJsonRecord, recordField, stringField, wireObject } from "./acp-json.policy.ts";

/*
 * The product check for the rows Claude Desktop draws for a command of a Gemini session, through the real launcher,
 * translator and shells (`_acp-stop-scene.ts`). Desktop draws one row for a Bash call, and a row of its own only for
 * a task whose call it never drew; it draws "Background command failed" for a row that ends after its call's error
 * result. So a command left running is told under the call Desktop drew, from its start to its one end, and a
 * command that fails while its turn waits for it has its row end before the call's result. What Desktop draws again
 * when it opens the session is the transcript, which holds the call and its result and no row of a task. Desktop asks
 * of a command by the call it drew, so a call made again under the id of a command left running is asked of itself.
 */

const TEST_TIMEOUT_MS: number = 180_000;
setDefaultTimeout(TEST_TIMEOUT_MS);
afterAll(endSuite);

/** The blocks of the line's message, when it has any. */
function blocksOf(line: JsonRecord): readonly JsonRecord[] {
  return arrayField(recordField(line, "message"), "content").filter(isJsonRecord);
}

/** What the lines hold of the tool use `callId`, in order: its `tool_use`, and each `tool_result` given it. */
function usesOf(lines: readonly JsonRecord[], callId: string): readonly unknown[] {
  return lines
    .flatMap(blocksOf)
    .filter((block) => block.id === callId || block.tool_use_id === callId)
    .map((block) => block.type);
}

/** The identity Desktop uses when it joins a live result to history on refocus. */
function resultIds(lines: readonly JsonRecord[], callId: string): readonly unknown[] {
  return lines
    .filter((line) =>
      blocksOf(line).some((block) => block.type === "tool_result" && block.tool_use_id === callId),
    )
    .map((line) => line.uuid);
}

/** Whether the frame gives the tool use `callId` an error result. */
function isErrorResultOf(frame: JsonRecord, callId: string): boolean {
  return (
    frame.type === "user" &&
    blocksOf(frame).some(
      (block) => block.type === "tool_result" && block.tool_use_id === callId && block.is_error === true,
    )
  );
}

/** The tool use each frame of the row `rowId` names, once each. */
function toolUsesOf(frames: readonly JsonRecord[], rowId: string): readonly unknown[] {
  return [...new Set(frames.filter((frame) => frame.task_id === rowId).map((frame) => frame.tool_use_id))];
}

/** Whether the work Desktop drew under the tool use `callId` is in the background, as the session answers it. */
async function backgroundedOf(session: Session, callId: string): Promise<JsonRecord | undefined> {
  const asked = await control(
    session,
    wireObject([
      ["subtype", "background_tasks"],
      ["tool_use_id", callId],
    ]),
  );
  return recordField(recordField(asked, "response"), "response");
}

/** `agy` is lost and another takes the conversation, which shows `row` again: where that connection's frames begin. */
async function carriedOver(session: Session, row: string): Promise<number> {
  await agyDies(session);
  const from = session.world.frames.length;
  await say(session, "Are you there?");
  await session.world.until({
    what: `${row} shown again`,
    settled: () => isRowShown(session.world.frames.slice(from), row),
  });
  return from;
}

test("a command left running is told Desktop under the call it drew, to one end, and the transcript holds the call alone", async () => {
  await inSession(async (session) => {
    const { frames } = session.world;
    const built = await startJob(session, { name: "built", command: finishingCommand(session.world) });
    const { callId, taskId } = built.job;
    await answer(session, "It is running.");
    // While it runs Desktop lists the task.
    expect(listedRowsOf(frames)).toContain(built.row);

    // The command ends by itself, and `agy` says so once more: the turn after shows that word was read.
    await endsByItself(session, built);
    await reportFinishedAgain(session, built.job);
    await turn(session, "Is it done?");
    expect(await session.world.close()).toBe(0);

    expect(toolUsesOf(frames, built.row)).toEqual([callId]);
    expect(frames.filter((frame) => frame.tool_use_id === taskId)).toEqual([]);
    expect(rowsOf(frames, taskId)).toEqual([built.row]);
    expect(toldOf(session, built.row)).toEqual(["completed"]);
    expect(listedRowsOf(frames)).not.toContain(built.row);
    expect(falseEnds(session)).toEqual([]);

    // Opened again, Desktop draws what the transcript holds: the call and its result, and no row of the task.
    const lines = await transcriptOf(session);
    expect(usesOf(lines, callId)).toEqual(["tool_use", "tool_result"]);
    const saved = resultIds(lines, callId);
    expect(saved).toEqual([expect.any(String)]);
    expect(resultIds(frames, callId)).toEqual(saved);
    expect(lines.filter((line) => line.type === "system" && line.task_id !== undefined)).toEqual([]);
    expect(lines.filter((line) => line.tool_use_id === taskId)).toEqual([]);
  });
});

test("a command that fails while its turn waits for it has its row end before the call's error result", async () => {
  await inSession(async (session) => {
    const { frames } = session.world;
    const failing = jobOf(session, { name: "failing", command: finishingCommand(session.world, 1) });
    await announce(session, failing);
    await launch(session, failing);
    await letGo(session, failing);
    await gone(session, failing);
    await reportFailed(session, failing, 1);
    await answer(session, "It failed.");
    expect(await session.world.close()).toBe(0);

    const row = rowsOf(frames, failing.callId).at(0) ?? "";
    const endAt = frames.findIndex((frame) => isEndOf(frame, row));
    const resultAt = frames.findIndex((frame) => isErrorResultOf(frame, failing.callId));
    expect(toldOf(session, row)).toEqual(["failed"]);
    expect(resultAt).toBeGreaterThan(-1);
    expect(endAt).toBeGreaterThan(-1);
    // Desktop drops a failed end it holds for a call whose result is an error, and draws one that comes after it.
    expect(endAt).toBeLessThan(resultAt);
    // Nothing was left of the call, so Desktop was shown no other row for it.
    const shown = frames.filter((frame) => frame.subtype === "task_started").map((frame) => frame.task_id);
    expect([...new Set(shown)]).toEqual([row]);
    expect(falseEnds(session)).toEqual([]);
  });
});

test("a Stop from the task list ends the row of a command left running, which Desktop knows by its call", async () => {
  await inSession(async (session) => {
    const { frames } = session.world;
    const target = await startJob(session, { name: "target", command: plainCommand(session.world) });
    const { callId } = target.job;
    await answer(session, "It is running.");
    expect(listedRowsOf(frames)).toContain(target.row);

    // Desktop knows the task by the call alone, and asks of it by that: the session answers of the task.
    expect(await backgroundedOf(session, callId)).toEqual({ backgrounded: true });

    expect(refusalIn(await stop(session, target.row))).toBe("");
    await gone(session, target.job);
    await rowEnded(session, target.row);
    expect(await session.world.close()).toBe(0);

    expect(frames.find((frame) => isEndOf(frame, target.row))).toMatchObject(
      wireObject([
        ["status", "stopped"],
        ["tool_use_id", callId],
      ]),
    );
    expect(toldOf(session, target.row)).toEqual(["stopped"]);
    expect(listedRowsOf(frames)).not.toContain(target.row);
    expect(falseEnds(session)).toEqual([]);
  });
});

test("a row shown again once agy is lost stays under the call Desktop drew, and has one end however often Stop is pressed", async () => {
  await inSession(async (session) => {
    const { frames } = session.world;
    const command = notingCommand(session.world);
    const left = await startJob(session, { name: "left", callId: "call-a", command });
    await answer(session, "It is running.");
    const owners = session.world.agyCount();
    const from = await carriedOver(session, left.row);
    await answer(session, "I am back.");
    // Restoring the running command and delivering the unread prompt share one replacement.
    expect(session.world.agyCount()).toBe(owners + 1);
    const messages = await messagesGivenIn(session.world.root);
    expect(messages.filter(({ text }) => text.includes("Are you there?"))).toHaveLength(1);

    // Its Stop is made on it alone and ends its row once; a second Stop finds no task, and tells Desktop no more.
    expect(await accountCarried(session, { job: left.job, row: left.row, from })).toEqual([]);
    expect((await stop(session, left.row)).kind).toBe("gone");
    expect(await session.world.close()).toBe(0);

    expect(toolUsesOf(frames, left.row)).toEqual(["call-a"]);
    expect(frames.filter((frame) => frame.tool_use_id === left.job.taskId)).toEqual([]);
    expect(toldOf(session, left.row)).toEqual(["stopped"]);
    expect(falseEnds(session)).toEqual([]);
  });
});

/** The ids of the calls Desktop was shown from the frame `from` on, in order. */
function callsShownFrom(session: Session, from: number): readonly string[] {
  return session.world.frames
    .slice(from)
    .filter((frame) => frame.type === "assistant")
    .flatMap((frame) => arrayField(recordField(frame, "message"), "content"))
    .filter(isJsonRecord)
    .filter((block) => block.type === "tool_use")
    .map((block) => stringField(block, "id") ?? "");
}

test("a call made again under the id of a command left running is shown under an id of its own, and the id stays the command's", async () => {
  await inSession(async (session) => {
    const left = await startJob(session, {
      name: "left",
      callId: "call-a",
      command: notingCommand(session.world),
    });
    await answer(session, "It is running.");
    expect(await backgroundedOf(session, "call-a")).toEqual({ backgrounded: true });

    // The `agy` that takes the conversation makes a call under the same id, and waits for its command.
    const from = await carriedOver(session, left.row);
    const waited = jobOf(session, {
      name: "waited",
      callId: "call-a",
      command: finishingCommand(session.world, 1),
    });
    await announce(session, waited);
    await launch(session, waited);
    // Desktop holds the left command's row under that id, so the new call is shown under another and asked of by it.
    await session.world.until({
      what: "the call made again shown to Desktop",
      settled: () => callsShownFrom(session, from).length > 0,
    });
    const [own = ""] = callsShownFrom(session, from);
    expect(own).not.toBe("call-a");
    expect((await backgroundedOf(session, own))?.backgrounded).toBe(false);
    expect(await backgroundedOf(session, "call-a")).toEqual({ backgrounded: true });

    await letGo(session, waited);
    await gone(session, waited);
    await reportFailed(session, waited, 1);
    await answer(session, "It failed.");
    // The id was the left command's alone throughout: its Stop is never read as the call made since.
    expect(await backgroundedOf(session, "call-a")).toEqual({ backgrounded: true });

    expect(await accountCarried(session, { job: left.job, row: left.row, from })).toEqual([]);
    expect(await session.world.close()).toBe(0);
    expect(falseEnds(session)).toEqual([]);
  });
});
