import { afterAll, expect, test } from "bun:test";
import { findControlReply, taskRowId } from "./_acp-fake.ts";
import {
  announced,
  COMMAND,
  commandEnd,
  commandRun,
  inSessionScene,
  type SessionScene,
  served,
  taskOf,
} from "./_acp-launch-session-scene.ts";
import {
  isProcessRunning,
  type Launched,
  ownGroup,
  recorded,
  STEP,
  waitReady,
} from "./_acp-launch-witness-scene.ts";
import { endOwned } from "./_acp-owned-processes.ts";
import { untilGroupGone } from "./_acp-unreaped-processes.ts";
import { waitUntil } from "./_acp-wait.ts";
import { arrayField, isJsonRecord, recordField } from "./acp-json.policy.ts";

/*
 * Two background calls `agy` left under one task's name, each with a command of its own: the session, the drawer,
 * the connection's real stop and watch, the real hook and real shells. The first call keeps the name, the second owns
 * one made from it and a row of its own, whichever order their commands start, end or are stopped in. A report of
 * the shared name says one of the commands ended and not which: it ends no row, early or late, and each row ends
 * when its own command is seen gone, told no terminal status, while the other's runs on listed.
 */

afterAll(endOwned);

/** The name the second call owns beside the first's. */
const OWNED = `${taskOf(STEP)}+call-b`;

/** What the session logs of a report of the shared name that it draws no end of. */
const REPORT_HELD = `a report of task ${taskOf(STEP)} was not drawn`;

/** The rows Desktop was last told are running. */
function listedNow(world: SessionScene): readonly unknown[] {
  const listed = world.emitted.findLast((line) => line.subtype === "background_tasks_changed");
  if (listed === undefined) {
    return [];
  }
  return arrayField(listed, "tasks")
    .filter(isJsonRecord)
    .map((task) => task.task_id);
}

/** `agy` answers the second call as left running under the first's task. */
function answeredUnderTheSameTask(world: SessionScene): void {
  world.agy.emit(commandRun("call-b"));
  world.agy.emit(
    commandEnd(
      "call-b",
      `Tool is running as a background task with task id: ${taskOf(STEP)}\nTask Description: ${COMMAND}`,
    ),
  );
}

/** `agy` answers the second call as left running under the first's task, and its shell then runs. */
async function secondUnderTheSameTask(world: SessionScene): Promise<Launched> {
  const line = await announced(world, "call-b", STEP);
  answeredUnderTheSameTask(world);
  await waitUntil(() =>
    world.emitted.some((frame) => frame.subtype === "task_started" && frame.tool_use_id === OWNED),
  );
  const shell = world.scene.launch(line);
  await recorded(world.scene.witness, "call-b");
  await waitReady(shell);
  return shell;
}

/** Ends a command as the test's own act, nobody reporting it, and waits until its whole group is gone. */
async function ended(shell: Launched): Promise<void> {
  ownGroup(process, shell)();
  await shell.exited;
  await untilGroupGone(process, shell.pid);
}

/** The body of the reply to `requestId`. */
function replied(world: SessionScene, requestId: string): unknown {
  return recordField(findControlReply(world.emitted, requestId), "response");
}

test("a report of a shared task's name ends no row; each call's row ends once its own command is seen gone, and the other's stays listed while it runs", async () => {
  await inSessionScene(async (world) => {
    const first = await served(world, { callId: "call-a", step: STEP, command: COMMAND });
    await waitReady(first);
    const second = await secondUnderTheSameTask(world);
    const firstRow = taskRowId(world.emitted, taskOf(STEP));
    const secondRow = taskRowId(world.emitted, OWNED);
    expect(firstRow).not.toBe(secondRow);

    await ended(second);
    world.endTask(STEP);
    await waitUntil(() => !listedNow(world).includes(secondRow), "the second call's row leave the list");
    expect(listedNow(world)).toContain(firstRow);
    expect(isProcessRunning(first.pid)).toBe(true);
    expect([...world.ends(STEP), ...world.endsOf(OWNED)]).toEqual([]);

    await ended(first);
    world.endTask(STEP);
    await waitUntil(() => !listedNow(world).includes(firstRow), "the first call's row leave the list");
    // Nobody said how either ended: neither is called completed, failed or stopped.
    expect([...world.ends(STEP), ...world.endsOf(OWNED)]).toEqual([]);
  });
});

test("the owned task stopped first, a late report of the shared name does not end the other call's row while its command runs", async () => {
  await inSessionScene(async (world) => {
    const first = await served(world, { callId: "call-a", step: STEP, command: COMMAND });
    await waitReady(first);
    const second = await secondUnderTheSameTask(world);
    const firstRow = taskRowId(world.emitted, taskOf(STEP));
    const secondRow = taskRowId(world.emitted, OWNED);

    await world.stop(secondRow, "stop-owned");
    expect(replied(world, "stop-owned")).toMatchObject({ subtype: "success" });
    await second.exited;
    expect(second.signalCode).toBe("SIGTERM");
    // `agy`'s report of the stopped command comes late, by the name the two calls shared.
    world.endTask(STEP, "failed");
    await waitUntil(() => world.logs.some((line) => line.includes(REPORT_HELD)), "the report's refusal");
    expect(world.ends(STEP)).toEqual([]);
    expect(listedNow(world)).toContain(firstRow);
    expect(isProcessRunning(first.pid)).toBe(true);
    await ended(first);
  });
});

test("the first call's command stopped before the second call is answered, the second still owns a row of its own, listed while its command runs", async () => {
  await inSessionScene(async (world) => {
    const first = await served(world, { callId: "call-a", step: STEP, command: COMMAND });
    await waitReady(first);
    const firstRow = taskRowId(world.emitted, taskOf(STEP));
    await world.stop(firstRow, "stop-first");
    expect(replied(world, "stop-first")).toMatchObject({ subtype: "success" });
    await first.exited;

    const second = await secondUnderTheSameTask(world);
    const secondRow = taskRowId(world.emitted, OWNED);
    await waitUntil(() => listedNow(world).includes(secondRow), "the second call's row listed");
    expect(world.endsOf(OWNED)).toEqual([]);
    expect(isProcessRunning(second.pid)).toBe(true);
    await ended(second);
  });
});

test("a report of a name the witness saw two launches announced under ends no row, before the second call's result names it", async () => {
  await inSessionScene(async (world) => {
    const first = await served(world, { callId: "call-a", step: STEP, command: COMMAND });
    await waitReady(first);
    const firstRow = taskRowId(world.emitted, taskOf(STEP));
    // The second call's hook announces it under the same task, and its command ends before `agy` answers the call.
    const second = world.scene.launch(await announced(world, "call-b", STEP));
    await recorded(world.scene.witness, "call-b");
    await waitReady(second);
    await ended(second);
    world.endTask(STEP);
    await waitUntil(() => world.logs.some((line) => line.includes(REPORT_HELD)), "the report's refusal");
    expect(world.ends(STEP)).toEqual([]);
    expect(listedNow(world)).toContain(firstRow);
    expect(isProcessRunning(first.pid)).toBe(true);
    // The second call's result comes after: its row is shown under a name of its own, and leaves the list once its
    // command, gone already, is seen gone, while the first's runs on listed.
    answeredUnderTheSameTask(world);
    await waitUntil(
      () => world.emitted.some((frame) => frame.subtype === "task_started" && frame.tool_use_id === OWNED),
      "the second call's row",
    );
    const secondRow = taskRowId(world.emitted, OWNED);
    await waitUntil(() => !listedNow(world).includes(secondRow), "the second call's row leave the list");
    expect(listedNow(world)).toContain(firstRow);
    expect(world.endsOf(OWNED)).toEqual([]);
    await ended(first);
  });
});
