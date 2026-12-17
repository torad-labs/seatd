import { afterAll, expect, test } from "bun:test";
import { CARRIED_TEST_MS } from "./_acp-carried-rows-scene.ts";
import { endOwned } from "./_acp-owned-processes.ts";
import { inReconnectScene } from "./_acp-reconnect-scene.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { JsonRecord } from "./acp.types.ts";
import { recordField } from "./acp-json.policy.ts";

/*
 * A Stop of a row this session does not hold is answered by where the row is recorded, and "not running" is said
 * only when every place it could be recorded was read. While the recovery root cannot be listed, or something under
 * it that has a folder's name cannot be looked at, a row another session's folder may record is said to be one that
 * could not be looked up, and nothing is stopped. Through the real session, witnesses and folders; what cannot be read
 * is made so as the file system makes it: it is no longer private.
 */

afterAll(endOwned);

/** A row id as the session mints one, which no folder of the scene records. */
const ELSEWHERE = "acp-task-00000000-0000-4000-8000-0000000000e1";

function errorOf(reply: JsonRecord | undefined): unknown {
  const response = recordField(reply, "response");
  return { subtype: response?.subtype, error: response?.error };
}

test(
  "a Stop asked while the recovery root cannot be listed says the row could not be looked up, and says it is not running only once the root was read",
  async () => {
    await inReconnectScene(async (scene) => {
      scene.say("zero");
      await waitUntil(() => scene.emitted.some((line) => line.type === "result"), "the first turn's end");
      const [witness] = scene.witnesses;
      if (witness === undefined) {
        throw new Error("the connection has no witness");
      }
      const root = witness.dir.slice(0, witness.dir.lastIndexOf("/"));
      // Anybody may enter the root now: it is not this user's own any more, and nothing under it is listed.
      await Bun.$`chmod 755 ${root}`.quiet();
      try {
        expect(errorOf(await scene.stop(ELSEWHERE, "unlistable"))).toEqual({
          subtype: "error",
          error: `stop_task: task ${ELSEWHERE} could not be looked up just now, so nothing was stopped; try again`,
        });
      } finally {
        await Bun.$`chmod 700 ${root}`.quiet();
      }
      expect(errorOf(await scene.stop(ELSEWHERE, "listable"))).toEqual({
        subtype: "error",
        error: `stop_task: no running task ${ELSEWHERE}`,
      });
    });
  },
  CARRIED_TEST_MS,
);

test(
  "a Stop asked while a folder under the recovery root cannot be looked at says the row could not be looked up, and says it is not running only once that folder was read",
  async () => {
    await inReconnectScene(async (scene) => {
      scene.say("zero");
      await waitUntil(() => scene.emitted.some((line) => line.type === "result"), "the first turn's end");
      const [witness] = scene.witnesses;
      if (witness === undefined) {
        throw new Error("the connection has no witness");
      }
      const root = witness.dir.slice(0, witness.dir.lastIndexOf("/"));
      // What another session left, as far as its name shows; anybody may enter it, so nothing in it is read.
      const other = `${root}/seatd-pipe-launches-${crypto.randomUUID()}`;
      await Bun.$`mkdir ${other}`.quiet();
      await Bun.$`chmod 755 ${other}`.quiet();
      expect(errorOf(await scene.stop(ELSEWHERE, "unlookable"))).toEqual({
        subtype: "error",
        error: `stop_task: task ${ELSEWHERE} could not be looked up just now, so nothing was stopped; try again`,
      });
      await Bun.$`chmod 700 ${other}`.quiet();
      expect(errorOf(await scene.stop(ELSEWHERE, "lookable"))).toEqual({
        subtype: "error",
        error: `stop_task: no running task ${ELSEWHERE}`,
      });
    });
  },
  CARRIED_TEST_MS,
);
