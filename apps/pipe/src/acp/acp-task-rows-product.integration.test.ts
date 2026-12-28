import { afterAll, expect, setDefaultTimeout, test } from "bun:test";
import { endSuite } from "./_acp-job-probe.adapter.ts";
import { falseEnds, toldOf } from "./_acp-stop-claims.ts";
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
import { isEndOf, listedRowsOf, refusalIn, rowsOf } from "./_acp-stop-frames.ts";
import { finishingCommand, plainCommand } from "./_acp-stop-jobs.ts";
import {
  answer,
  closeSession,
  control,
  inSession,
  rowEnded,
  type Session,
  stop,
  turn,
} from "./_acp-stop-scene.ts";
import type { JsonRecord } from "./acp.types.ts";
import { arrayField, isJsonRecord, parseJsonRecordLine, recordField, wireObject } from "./acp-json.policy.ts";

/*
 * The product check for the rows Claude Desktop draws for a command of a Gemini session, through the real launcher,
 * translator and shells (`_acp-stop-scene.ts`). Desktop draws one row for a Bash call, and a row of its own only for
 * a task whose call it never drew; it draws "Background command failed" for a row that ends after its call's error
 * result. So a command left running is told under the call Desktop drew, from its start to its one end, and a
 * command that fails while its turn waits for it has its row end before the call's result. What Desktop draws again
 * when it opens the session is the transcript, which holds the call and its result and no row of a task.
 */

const TEST_TIMEOUT_MS: number = 180_000;
const TRANSCRIPTS: Bun.Glob = new Bun.Glob("**/projects/*/*.jsonl");

setDefaultTimeout(TEST_TIMEOUT_MS);
afterAll(endSuite);

/** Every line of the Claude transcripts under the session's tree. */
async function transcriptOf(session: Session): Promise<readonly JsonRecord[]> {
  const lines: JsonRecord[] = [];
  for await (const path of TRANSCRIPTS.scan({ cwd: session.world.root, dot: true, absolute: true })) {
    const text = await Bun.file(path).text();
    for (const raw of text.split("\n")) {
      const line = parseJsonRecordLine(raw);
      if (line !== undefined) {
        lines.push(line);
      }
    }
  }
  return lines;
}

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

test("a command left running is told Desktop under the call it drew, to one end, and the transcript holds the call alone", async () => {
  await inSession(async (session) => {
    const { frames } = session.world;
    const built = await startJob(session, { name: "built", command: finishingCommand(session.world) });
    const { callId, taskId } = built.job;
    await answer(session, "It is running.");
    // While it runs Desktop lists the task, whose row is the call's own tool use and never the task's name.
    expect(listedRowsOf(frames)).toContain(built.row);
    expect(rowsOf(frames, callId)).not.toContain(built.row);

    // The command ends by itself, and `agy` says so once more: the turn after shows that word was read.
    await endsByItself(session, built);
    await reportFinishedAgain(session, built.job);
    await turn(session, "Is it done?");
    expect(await closeSession(session)).toBe(0);

    expect(toolUsesOf(frames, built.row)).toEqual([callId]);
    expect(frames.filter((frame) => frame.tool_use_id === taskId)).toEqual([]);
    expect(rowsOf(frames, taskId)).toEqual([built.row]);
    expect(toldOf(session, built.row)).toEqual(["completed"]);
    expect(listedRowsOf(frames)).not.toContain(built.row);
    expect(falseEnds(session)).toEqual([]);

    // Opened again, Desktop draws what the transcript holds: the call and its result, and no row of the task.
    const lines = await transcriptOf(session);
    expect(usesOf(lines, callId)).toEqual(["tool_use", "tool_result"]);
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
    await reportFailed(session, failing, "Command exited with code 1.");
    await answer(session, "It failed.");
    expect(await closeSession(session)).toBe(0);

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
    const asked = await control(
      session,
      wireObject([
        ["subtype", "background_tasks"],
        ["tool_use_id", callId],
      ]),
    );
    expect(recordField(recordField(asked, "response"), "response")).toEqual({ backgrounded: true });

    expect(refusalIn(await stop(session, target.row))).toBe("");
    await gone(session, target.job);
    await rowEnded(session, target.row);
    expect(await closeSession(session)).toBe(0);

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
