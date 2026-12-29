import { expect, test } from "bun:test";
import { findControlReply } from "./_acp-fake.ts";
import { UNCONFIRMED_AT_ONCE_MS } from "./_acp-stop-connection-scene.ts";
import { listedAfter, listedRowsOf } from "./_acp-stop-frames.ts";
import {
  CALL,
  CONVERSATION,
  GUIDANCE,
  namedSubagent,
  PROMPT,
  replyTo,
  requestIdOf,
  STILL_WORKING,
  stopLogs,
  UNTIL_TOLD_MS,
} from "./_acp-subagent-stop-scene.ts";
import { waitUntil } from "./_acp-wait.ts";
import { recordField } from "./acp-json.policy.ts";

/*
 * Desktop's `stop_task` of a subagent whose conversation `agy` has named. The row ends only once `agy` confirmed that
 * subagent's end, as the end of its spawn's own call. A Stop that is still being carried out when it is answered fails
 * in nothing, so Desktop is told success and shown the row as running again at once; it ends once, when `agy` says so.
 * What ends a subagent that goes on is in `acp-subagent-end.service.test.ts`, and what a report read from the parent's
 * transcript does to a stop is in `acp-session-stop-subagent-report.service.test.ts`.
 */

test("a subagent stop waits for agy to confirm the subagent's end, and that end is the stop", async () => {
  const scene = await namedSubagent(UNTIL_TOLD_MS);
  try {
    scene.press("stop-1");
    await waitUntil(() => scene.cancels().length > 0, "the cancel");
    // A second request is answered while the first waits: nothing is said of a cancel that was only asked for.
    scene.press("after", "nothing-here");
    await replyTo(scene, "after");
    expect(findControlReply(scene.emitted, "stop-1")).toBeUndefined();
    expect(scene.ends()).toEqual([]);

    scene.confirm();
    const reply = await replyTo(scene, "stop-1");
    expect(reply).toEqual({ subtype: "success", response: {}, ...requestIdOf("stop-1") });
    expect(scene.cancels()).toEqual([CONVERSATION]);
    expect(scene.ends()).toEqual(["stopped"]);
    // Desktop ends the row on success: the row's own end was written first.
    const end = scene.emitted.findIndex((line) => line.subtype === "task_notification");
    expect(end).toBeLessThan(scene.emitted.findIndex((line) => recordField(line, "response") === reply));
    expect(stopLogs(scene)).toContain(
      `seatd-pipe: stop_task answered (request=stop-1 generation=unknown task=${CALL} owner=subagent outcome=stopped reply=ok)`,
    );
  } finally {
    await scene.finish();
  }
});

test("a Stop of a subagent agy has not confirmed ended is no failure, and the row is not ended by it: it is listed again at once, no report ends it, and it ends once when agy says so", async () => {
  const scene = await namedSubagent(UNCONFIRMED_AT_ONCE_MS);
  try {
    scene.press("stop-1");
    expect(await replyTo(scene, "stop-1")).toEqual({
      subtype: "success",
      response: {},
      ...requestIdOf("stop-1"),
    });
    expect(listedAfter(scene.emitted, "stop-1")).toEqual([scene.row]);
    expect(scene.cancels()).toEqual([CONVERSATION]);
    expect(scene.ends()).toEqual([]);

    // The stop was made and not confirmed: a report read from here on is as likely a question as an end.
    scene.report("completed", GUIDANCE);
    scene.report("failed");
    scene.works(STILL_WORKING);
    await waitUntil(() => scene.progress().includes(STILL_WORKING), "the subagent working on");
    expect(scene.ends()).toEqual([]);
    expect(listedRowsOf(scene.emitted)).toEqual([scene.row]);

    scene.confirm();
    await waitUntil(() => scene.ends().length > 0, "the subagent's end");
    scene.confirm();
    scene.report("completed");
    await waitUntil(() => stopLogs(scene).length > 1, "the late end's line");
    expect(scene.ends()).toEqual(["stopped"]);
    expect(stopLogs(scene)).toEqual([
      `seatd-pipe: stop_task answered (request=stop-1 generation=unknown task=${CALL} owner=subagent outcome=pending reply=ok)`,
      `seatd-pipe: stop_task settled (request=stop-1 generation=unknown task=${CALL} owner=subagent outcome=told_ended)`,
    ]);
    // What the subagent was asked, and what it wrote, are in no line of the log.
    expect(scene.logs.join("\n")).not.toContain(PROMPT);
    expect(scene.logs.join("\n")).not.toContain(GUIDANCE);
  } finally {
    await scene.finish();
  }
});

test("a second Stop of a subagent whose end is still waited for joins the wait: one cancel is sent, and both are answered alike", async () => {
  const scene = await namedSubagent(UNTIL_TOLD_MS);
  try {
    scene.press("stop-1");
    await waitUntil(() => scene.cancels().length > 0, "the cancel");
    scene.press("stop-2");
    scene.press("after", "nothing-here");
    await replyTo(scene, "after");
    expect(scene.cancels()).toEqual([CONVERSATION]);

    scene.confirm();
    expect(await replyTo(scene, "stop-1")).toMatchObject({ subtype: "success" });
    expect(await replyTo(scene, "stop-2")).toMatchObject({ subtype: "success" });
    expect(scene.cancels()).toEqual([CONVERSATION]);
    expect(scene.ends()).toEqual(["stopped"]);
  } finally {
    await scene.finish();
  }
});

test("a Stop pressed again after the wait ran out tells agy again, and still ends no row", async () => {
  const scene = await namedSubagent(UNCONFIRMED_AT_ONCE_MS);
  try {
    scene.press("stop-1");
    expect(await replyTo(scene, "stop-1")).toMatchObject({ subtype: "success" });
    scene.press("stop-2");
    expect(await replyTo(scene, "stop-2")).toMatchObject({ subtype: "success" });
    expect(listedAfter(scene.emitted, "stop-2")).toEqual([scene.row]);
    expect(scene.cancels()).toEqual([CONVERSATION, CONVERSATION]);
    expect(scene.ends()).toEqual([]);
  } finally {
    await scene.finish();
  }
});

test("a Stop of a row nothing runs under lets the row go, one that names no row is an error, and no row is listed for either", async () => {
  const scene = await namedSubagent(UNCONFIRMED_AT_ONCE_MS);
  try {
    scene.press("stop-none", "nothing-here");
    expect(await replyTo(scene, "stop-none")).toEqual({
      subtype: "success",
      ...requestIdOf("stop-none"),
      response: {},
    });
    scene.ask("stop-unnamed", { subtype: "stop_task" });
    expect(await replyTo(scene, "stop-unnamed")).toEqual({
      subtype: "error",
      ...requestIdOf("stop-unnamed"),
      error: "stop_task: task_id must be a string",
    });
    expect(listedAfter(scene.emitted, "stop-none")).toBeUndefined();
    expect(listedAfter(scene.emitted, "stop-unnamed")).toBeUndefined();
    expect(scene.cancels()).toEqual([]);
    expect(stopLogs(scene)).toEqual([
      "seatd-pipe: stop_task answered (request=stop-none generation=unknown task=none owner=none outcome=not_found reply=ok)",
      "seatd-pipe: stop_task answered (request=stop-unnamed generation=unknown task=none owner=none outcome=malformed reply=error)",
    ]);
  } finally {
    await scene.finish();
  }
});
