import { afterAll, expect, test } from "bun:test";
import { findControlReply, taskRowId } from "./_acp-fake.ts";
import { commandRun, endedInForeground, inSessionScene } from "./_acp-launch-session-scene.ts";
import {
  announcedCommand,
  commandCall,
  heard,
  isProcessRunning,
  ownGroup,
  recorded,
} from "./_acp-launch-witness-scene.ts";
import { endOwned } from "./_acp-owned-processes.ts";
import { waitUntil } from "./_acp-wait.ts";
import { recordField, wireObject } from "./acp-json.policy.ts";

/*
 * The id Desktop knows a row by is not a name `agy` gave: a call id used again is shown under a face this translator
 * makes up, and another call of `agy`'s may bear that very face as its own id, with a launch recorded under it. A
 * Stop of the row names the launch of the row's own invocation or none. Through the real session, drawer, connection
 * stop, hook, shims and a real shell that says each signal it is sent: the other command is never sent one.
 */

afterAll(endOwned);

const REUSED = "call-x";
/** The face the second use of `call-x` is shown under, and the id `agy` itself gave another call. */
const SHARED_FACE = "call-x_r2";
/** Says each stop signal it is sent, and goes on. */
const COUNTING = "trap 'echo term' TERM; echo ready; while :; do sleep 0.05; done";
/** Long enough for a signal that was sent to have been said by the job. */
const SETTLE_MS = 300;

test("a Stop of a call shown under the id another running command was launched under is refused, and that command is sent no signal", async () => {
  await inSessionScene(async (world) => {
    await endedInForeground(world, REUSED);
    // The id is used again, for a command no hook has announced yet: its row is shown under a made-up face.
    world.agy.emit(commandRun(REUSED));
    await waitUntil(
      () => world.emitted.some((line) => line.subtype === "task_started" && line.tool_use_id === SHARED_FACE),
      "the second call's row",
    );
    const row = taskRowId(world.emitted, SHARED_FACE);
    // Another command bears that face as the id `agy` gave its call, and runs: its launch is recorded under it.
    const commandLine = await announcedCommand(world.scene.witness, commandCall(SHARED_FACE, COUNTING));
    const other = world.scene.launch(commandLine);
    const endGroup = ownGroup(process, other);
    try {
      const said = heard(other);
      await recorded(world.scene.witness, SHARED_FACE);
      await said.until("ready");

      await world.stop(row, "stop-1");
      expect(recordField(findControlReply(world.emitted, "stop-1"), "response")).toEqual({
        subtype: "error",
        ...wireObject([["request_id", "stop-1"]]),
        error:
          "stop_task: seatd-pipe could not identify this command's launch, so nothing was stopped; press Stop again to choose what happens to it",
      });
      await Bun.sleep(SETTLE_MS);
      expect(isProcessRunning(other.pid)).toBe(true);
      endGroup();
      expect((await said.rest()).split("\n").filter((line) => line === "term")).toEqual([]);
    } finally {
      endGroup();
    }
  });
});
