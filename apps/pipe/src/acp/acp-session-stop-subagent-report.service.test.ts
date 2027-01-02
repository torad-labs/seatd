import { expect, test } from "bun:test";
import { findControlReply } from "./_acp-fake.ts";
import { listedRowsOf } from "./_acp-stop-frames.ts";
import {
  CONVERSATION,
  GUIDANCE,
  namedSubagent,
  replyTo,
  requestIdOf,
  STILL_WORKING,
  UNTIL_TOLD_MS,
} from "./_acp-subagent-stop-scene.ts";
import { waitUntil } from "./_acp-wait.ts";

/*
 * What a report the subagent's conversation writes to the parent's transcript is to a Desktop stop of that subagent.
 * `agy` writes one when the subagent has finished, and when it asks for guidance and works on, and nothing tells the
 * two apart. So once a stop is made, a report confirms nothing and ends no row: the stop succeeds only when the spawn's
 * own call ends. With no stop made, a report ends the row as it always did.
 */

test("contradictory reports after a cancel remain progress until ACP confirms the stop", async () => {
  const scene = await namedSubagent(UNTIL_TOLD_MS);
  try {
    scene.press("stop-1");
    await waitUntil(() => scene.cancels().length > 0, "the cancel");

    for (const marked of ["completed", "failed"] as const) {
      const before = scene.progress().length;
      scene.report(marked, GUIDANCE);
      scene.works(STILL_WORKING);
      await waitUntil(() => scene.progress().slice(before).includes(STILL_WORKING), `work after ${marked}`);
      scene.press(`after-${marked}`, "nothing-here");
      await replyTo(scene, `after-${marked}`);
      // The cancel was dispatched and a message came from the right conversation: neither is the subagent's end.
      expect(findControlReply(scene.emitted, "stop-1"), marked).toBeUndefined();
      expect(scene.ends(), marked).toEqual([]);
      expect(listedRowsOf(scene.emitted), marked).toEqual([scene.row]);
      // What it asked is drawn as the row's own word, and the log is told the message ended nothing.
      expect(scene.progress().slice(before), marked).toContain(GUIDANCE);
      expect(scene.logs).toContain(
        `seatd-pipe: an agy message changed no task (request=unnumbered generation=unknown kind=report:${marked} result=unconfirmed)`,
      );
    }

    scene.confirm();
    expect(await replyTo(scene, "stop-1")).toEqual({
      subtype: "success",
      response: {},
      ...requestIdOf("stop-1"),
    });
    expect(scene.ends()).toEqual(["stopped"]);
    expect(scene.cancels()).toEqual([CONVERSATION]);
    // What the subagent wrote is in no line of the log.
    expect(scene.logs.join("\n")).not.toContain(GUIDANCE);
  } finally {
    await scene.finish();
  }
});

test("a report read before any stop is made still ends the row as agy marked it, and a stop then closes it", async () => {
  const scene = await namedSubagent(UNTIL_TOLD_MS);
  try {
    scene.report("completed");
    expect(scene.ends()).toEqual(["completed"]);

    scene.press("stop-1");
    expect(await replyTo(scene, "stop-1")).toMatchObject({ subtype: "success" });
    expect(scene.cancels()).toEqual([]);
    expect(scene.ends()).toEqual(["completed"]);
  } finally {
    await scene.finish();
  }
});
