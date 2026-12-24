import { afterAll, expect, test } from "bun:test";
import { taskRowId } from "./_acp-fake.ts";
import { updateOf } from "./_acp-fake-connection.ts";
import {
  announced,
  COMMAND,
  commandRun,
  inSessionScene,
  served,
  taskOf,
} from "./_acp-launch-session-scene.ts";
import { heard, isProcessRunning, ownGroup, recorded, STEP, waitReady } from "./_acp-launch-witness-scene.ts";
import { endOwned } from "./_acp-owned-processes.ts";
import { waitUntil } from "./_acp-wait.ts";

/*
 * Desktop's `stop_task` of a command `agy` left running as a task, with nothing given in place of any part of it: the
 * session, the drawer, the connection's real stop, the real hook and shims, and real shells. What Desktop is told (the
 * answer to its request, and the task's one end) is held against what the system says of the shells the test started.
 */

// A scene whose test Bun timed out never reached its `finally`: the file's own scope ends what it left.
afterAll(endOwned);

/** Says each stop signal it is sent, and goes on. */
const COUNTING = "trap 'echo term' TERM; echo ready; while :; do sleep 0.05; done";
/** A stop given this long answers a command that does not end as still running, at once. */
const AT_ONCE_MS = 20;
/** Longer than the wait of no length the session is given here, so what a stop's watch saw has been drawn. */
const DRAWN_MS = 20;
/** Long enough that what `agy` reports right after a stop comes before the row would be retired unreported. */
const AGY_FIRST_MS = 5000;
const NOT_YET_STOPPED = {
  response: {
    subtype: "error",
    error:
      "stop_task: the command was sent SIGTERM and has not exited yet, so it stays listed until it ends; " +
      "seatd-pipe does not force it",
  },
};

test("a stop of one of two alike background commands ends that one, seen to end, and its task once, as stopped", async () => {
  await inSessionScene(async (world) => {
    const shellA = await served(world, { callId: "call-a", step: STEP, command: COMMAND });
    const shellB = await served(world, { callId: "call-b", step: STEP + 1, command: COMMAND });
    await Promise.all([waitReady(shellA), waitReady(shellB)]);
    expect(await world.stop(taskRowId(world.emitted, taskOf(STEP)))).toMatchObject({
      response: { subtype: "success" },
    });
    // Success was said of an exit already seen, and of that command's alone.
    expect(isProcessRunning(shellA.pid)).toBe(false);
    expect(isProcessRunning(shellB.pid)).toBe(true);
    await shellA.exited;
    expect(shellA.signalCode).toBe("SIGTERM");
    expect(world.ends(STEP)).toEqual(["stopped"]);
    // What `agy` reports of the same exit afterwards is not a second end, and the other task has not ended at all.
    world.endTask(STEP);
    expect(world.ends(STEP)).toEqual(["stopped"]);
    expect(world.ends(STEP + 1)).toEqual([]);
  });
});

test("a background command that outlives its stop is not said to be stopped: it stays listed, is signalled once, and ends once", async () => {
  await inSessionScene(
    async (world) => {
      const shell = await served(world, { callId: "call-a", step: STEP, command: COUNTING });
      const endGroup = ownGroup(process, shell);
      try {
        const said = heard(shell);
        await said.until("ready");
        const row = taskRowId(world.emitted, taskOf(STEP));
        expect(await world.stop(row, "stop-first")).toMatchObject(NOT_YET_STOPPED);
        await said.until("term");
        expect(await world.stop(row, "stop-second")).toMatchObject(NOT_YET_STOPPED);
        expect(isProcessRunning(shell.pid)).toBe(true);
        expect(world.ends(STEP)).toEqual([]);
        // The test's own end of it, long after both stops answered: nothing of seatd-pipe's forced it.
        endGroup();
        await waitUntil(() => world.ends(STEP).length > 0, "the task's end once its command was seen gone");
        await Bun.sleep(DRAWN_MS);
        expect(world.ends(STEP)).toEqual(["stopped"]);
        expect((await said.rest()).split("\n").filter((line) => line === "term")).toHaveLength(1);
      } finally {
        endGroup();
      }
    },
    { observeMs: AT_ONCE_MS },
  );
});

test("a stop of a background command that just ended by itself says it is no longer running, and it ends as agy reports", async () => {
  await inSessionScene(
    async (world) => {
      const shell = await served(world, { callId: "call-a", step: STEP, command: "echo ready" });
      expect(await shell.exited).toBe(0);
      expect(await world.stop(taskRowId(world.emitted, taskOf(STEP)))).toMatchObject({
        response: { subtype: "error", error: "stop_task: the command is no longer running" },
      });
      expect(world.ends(STEP)).toEqual([]);
      world.endTask(STEP);
      expect(world.ends(STEP)).toEqual(["completed"]);
      expect(shell.signalCode).toBeNull();
      // `agy` is left long enough to report: with no report at all the row is retired unreported
      // (`acp-session-stop-unreported.service.integration.test.ts`).
    },
    { stopSettleMs: AGY_FIRST_MS },
  );
});

test("a stop of a command still in the foreground ends its shell, seen to end, and its call ends once, as stopped, with agy's own result", async () => {
  await inSessionScene(async (world) => {
    const line = await announced(world, "call-a", STEP);
    world.agy.emit(commandRun("call-a"));
    await waitUntil(
      () => world.emitted.some((entry) => entry.subtype === "task_started" && entry.tool_use_id === "call-a"),
      "the call's row",
    );
    const shell = world.scene.launch(line);
    await waitReady(shell);
    await recorded(world.scene.witness, "call-a");
    const ends = (): readonly unknown[] =>
      world.emitted
        .filter((entry) => entry.subtype === "task_notification" && entry.tool_use_id === "call-a")
        .map((entry) => entry.status);
    expect(await world.stop(taskRowId(world.emitted, "call-a"))).toMatchObject({
      response: { subtype: "success" },
    });
    // Success was said of an exit already seen.
    expect(isProcessRunning(shell.pid)).toBe(false);
    await shell.exited;
    expect(shell.signalCode).toBe("SIGTERM");
    // The call's result is still `agy`'s to give: its row ends when that comes, as the stop it was.
    expect(ends()).toEqual([]);
    world.agy.emit(
      updateOf({
        sessionUpdate: "tool_call_update",
        toolCallId: "call-a",
        status: "failed",
        content: [{ type: "content", content: { type: "text", text: "Terminated" } }],
      }),
    );
    await waitUntil(() => ends().length > 0, "the call's end once agy reported it");
    expect(ends()).toEqual(["stopped"]);
    expect(JSON.stringify(world.emitted.filter((entry) => entry.type === "user"))).toContain("Terminated");
  });
});

test("a stop of the task agy's transcript told of a call ends its shell and the task's row once, and leaves the call's own end as agy gave it", async () => {
  await inSessionScene(async (world) => {
    const line = await announced(world, "call-a", STEP);
    world.agy.emit(commandRun("call-a"));
    const isShown = (toolUseId: string): boolean =>
      world.emitted.some((entry) => entry.subtype === "task_started" && entry.tool_use_id === toolUseId);
    await waitUntil(() => isShown("call-a"), "the call's row");
    const shell = world.scene.launch(line);
    await waitReady(shell);
    await recorded(world.scene.witness, "call-a");
    // `agy`'s transcript tells the task it made of the call. That is `agy`'s own answer to the call, read from its
    // transcript: the command went to the background. So the call's row ends, completed, and the task's row runs on.
    world.tellRunning(STEP, COMMAND);
    expect(world.endsOf("call-a")).toEqual(["completed"]);
    expect(world.ends(STEP)).toEqual([]);
    await waitUntil(() => isShown(taskOf(STEP)), "the task's row");
    const taskRow = taskRowId(world.emitted, taskOf(STEP));
    expect(taskRow).not.toBe(taskRowId(world.emitted, "call-a"));

    expect(await world.stop(taskRow)).toMatchObject({ response: { subtype: "success" } });
    expect(isProcessRunning(shell.pid)).toBe(false);
    await shell.exited;
    expect(shell.signalCode).toBe("SIGTERM");
    expect(world.ends(STEP)).toEqual(["stopped"]);
    // The stop was made on the task's row: it rewrites no end of the call's.
    expect(world.endsOf("call-a")).toEqual(["completed"]);
    // What `agy` says of the call afterwards is no second end of either row. The call shown after it is read after it.
    world.agy.emit(
      updateOf({
        sessionUpdate: "tool_call_update",
        toolCallId: "call-a",
        status: "failed",
        content: [{ type: "content", content: { type: "text", text: "Terminated" } }],
      }),
    );
    world.agy.emit(commandRun("call-after"));
    await waitUntil(() => isShown("call-after"), "the row of a call agy made after its late word");
    expect(world.endsOf("call-a")).toEqual(["completed"]);
    expect(world.ends(STEP)).toEqual(["stopped"]);
  });
});
