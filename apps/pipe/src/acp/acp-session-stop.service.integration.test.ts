import { afterAll, expect, test } from "bun:test";
import { findControlReply, taskRowId } from "./_acp-fake.ts";
import {
  announced,
  backgrounded,
  COMMAND,
  inSessionScene,
  type SessionScene,
  served,
  taskOf,
} from "./_acp-launch-session-scene.ts";
import { heard, isProcessRunning, ownGroup, recorded, STEP, waitReady } from "./_acp-launch-witness-scene.ts";
import { endOwned } from "./_acp-owned-processes.ts";
import { untilGroupGone } from "./_acp-unreaped-processes.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { JsonRecord, JsonValue } from "./acp.types.ts";
import { arrayField, isJsonRecord, recordField, wireObject } from "./acp-json.policy.ts";

/*
 * What Desktop is told of a `stop_task` that ended nothing, with nothing given in place of any part of it: the
 * session, the drawer, the connection's real stop, the real hook and shims, and real shells. Desktop ends a row on
 * success and guesses it stopped until told otherwise, so each refusal here is held to three things: the kind of
 * reply, the row listed again at once, and the row's one end being what the command itself did.
 */

// A scene whose test Bun timed out never reached its `finally`: the file's own scope ends what it left.
afterAll(endOwned);

/** Says each stop signal it is sent, and goes on. */
const COUNTING = "trap 'echo term' TERM; echo ready; while :; do sleep 0.05; done";
/** A stop given this long answers a command that does not end as still running, at once. */
const AT_ONCE_MS = 20;
/** Longer than the wait of no length the session is given here, so what a stop's watch saw has been drawn. */
const DRAWN_MS = 20;
const FAILURE_CODE = 3;
/** Long enough that what `agy` reports right after a stop comes before the row would be retired unreported. */
const AGY_FIRST_MS = 5000;
/** The id each reply carries of the one stop these tests ask. */
const STOP_1 = wireObject([["request_id", "stop-1"]]);
/** Words of the command these tests run that no log line may carry. */
const COMMAND_WORDS = /trap|sleep 0\.05/u;
const ROW_FRAME = /^task_|^background_tasks_changed$/u;
const NAMES_A_PID = /pid/iu;
const NOT_YET_STOPPED =
  "stop_task: the command was sent SIGTERM and has not exited yet, so it stays listed until it ends; " +
  "seatd-pipe does not force it";

/** The body of the reply to `requestId`. */
function replied(world: SessionScene, requestId: string): JsonRecord | undefined {
  return recordField(findControlReply(world.emitted, requestId), "response");
}

/** The rows listed to Desktop in the frame written right after the reply to `requestId`; none when it is no list. */
function listedAfter(world: SessionScene, requestId: string): readonly unknown[] | undefined {
  const reply = findControlReply(world.emitted, requestId);
  if (reply === undefined) {
    return undefined;
  }
  const next = world.emitted[world.emitted.indexOf(reply) + 1];
  if (next?.subtype !== "background_tasks_changed") {
    return undefined;
  }
  return arrayField(next, "tasks")
    .filter(isJsonRecord)
    .map((task) => task.task_id);
}

/** What the log says of the stop `requestId`. */
function stopLogs(world: SessionScene, requestId: string): readonly string[] {
  return world.logs.filter(
    (line) => line.startsWith("seatd-pipe: stop_task ") && line.includes(`request=${requestId} `),
  );
}

function logLine(said: { readonly event: string; readonly rest: string }): string {
  return `seatd-pipe: stop_task ${said.event} (request=stop-1 generation=unknown task=${taskOf(STEP)} owner=command ${said.rest})`;
}

test("a stop of a command no hook announced is refused with no code, listed again at once, and ends as agy reports", async () => {
  await inSessionScene(async (world) => {
    // `agy` made a task of a call the hook never saw: nothing says which process, if any, is its command.
    await backgrounded(world, "call-a", STEP);
    const row = taskRowId(world.emitted, taskOf(STEP));
    await world.stop(row, "stop-1");
    expect(replied(world, "stop-1")).toEqual({
      subtype: "error",
      ...STOP_1,
      error: "stop_task: seatd-pipe could not identify this command's launch, so nothing was stopped",
    });
    expect(listedAfter(world, "stop-1")).toEqual([row]);
    expect(world.ends(STEP)).toEqual([]);
    world.endTask(STEP);
    expect(world.ends(STEP)).toEqual(["completed"]);
    expect(stopLogs(world, "stop-1")).toEqual([
      logLine({ event: "answered", rest: "outcome=unidentified reply=error" }),
    ]);
  });
});

test("a stop of a task two running commands claim is refused with no code, signals neither, and the row is listed again", async () => {
  await inSessionScene(async (world) => {
    const first = await served(world, { callId: "call-a", step: STEP, command: COMMAND });
    // A second call the hook announced at the same step answers to the same task.
    const second = world.scene.launch(await announced(world, "call-b", STEP));
    await recorded(world.scene.witness, "call-b");
    await Promise.all([waitReady(first), waitReady(second)]);
    const row = taskRowId(world.emitted, taskOf(STEP));
    await world.stop(row, "stop-1");
    expect(replied(world, "stop-1")).toEqual({
      subtype: "error",
      ...STOP_1,
      error: "stop_task: more than one command could belong to this task, so nothing was stopped",
    });
    expect(listedAfter(world, "stop-1")).toEqual([row]);
    expect(isProcessRunning(first.pid)).toBe(true);
    expect(isProcessRunning(second.pid)).toBe(true);
    expect(world.ends(STEP)).toEqual([]);
  });
});

test("a stop of a command whose processes cannot be told apart is refused as unsupported, signals nothing, and keeps the row", async () => {
  await inSessionScene(async (world) => {
    // In the test runner's own group: a signal to "its group" would end the runner and every test with it.
    const shell = await served(world, { callId: "call-a", step: STEP, command: COMMAND, isUngrouped: true });
    await waitReady(shell);
    const row = taskRowId(world.emitted, taskOf(STEP));
    await world.stop(row, "stop-1");
    expect(replied(world, "stop-1")).toEqual({
      subtype: "error",
      ...STOP_1,
      ...wireObject([["error_code", "unsupported_request"]]),
      error:
        "stop_task: seatd-pipe could not verify which processes are this command's, so nothing was stopped",
    });
    expect(listedAfter(world, "stop-1")).toEqual([row]);
    expect(isProcessRunning(shell.pid)).toBe(true);
    expect(world.ends(STEP)).toEqual([]);
    expect(stopLogs(world, "stop-1")).toEqual([
      logLine({ event: "answered", rest: "outcome=unverified reply=unsupported_request" }),
    ]);
  });
});

test("a stop of a command that had failed by itself says it is no longer running, and the row ends once, as agy then reports it failed, never as stopped", async () => {
  const body = async (world: SessionScene): Promise<void> => {
    const shell = await served(world, {
      callId: "call-a",
      step: STEP,
      command: `echo ready; exit ${FAILURE_CODE}`,
    });
    expect(await shell.exited).toBe(FAILURE_CODE);
    const row = taskRowId(world.emitted, taskOf(STEP));
    await world.stop(row, "stop-1");
    expect(replied(world, "stop-1")).toEqual({
      subtype: "error",
      ...STOP_1,
      error: "stop_task: the command is no longer running",
    });
    // `agy` has not said how it ended: the row stays, and is shown running until it does.
    expect(listedAfter(world, "stop-1")).toEqual([row]);
    expect(world.ends(STEP)).toEqual([]);
    world.endTask(STEP, "failed");
    world.endTask(STEP, "failed");
    expect(world.ends(STEP)).toEqual(["failed"]);
    expect(shell.signalCode).toBeNull();
    expect(stopLogs(world, "stop-1")).toEqual([
      logLine({ event: "answered", rest: "outcome=none reply=error" }),
    ]);
  };
  // `agy` is left long enough to report: with no report at all the row is retired unreported
  // (`acp-session-stop-unreported.service.integration.test.ts`).
  await inSessionScene(body, { stopSettleMs: AGY_FIRST_MS });
});

test.each([
  { label: "success, as completed", status: "completed", immediate: ["completed"], reads: "completed" },
  { label: "failure, as stopped once the group is gone", status: "failed", immediate: [], reads: "stopped" },
] as const)(
  "a command still running after its stop is listed again at once and ends once when agy reports $label",
  async ({ status, immediate, reads }) => {
    await inSessionScene(
      async (world) => {
        const shell = await served(world, { callId: "call-a", step: STEP, command: COUNTING });
        const endGroup = ownGroup(process, shell);
        try {
          await heard(shell).until("ready");
          const row = taskRowId(world.emitted, taskOf(STEP));
          await world.stop(row, "stop-1");
          expect(replied(world, "stop-1")).toEqual({
            subtype: "error",
            ...STOP_1,
            error: NOT_YET_STOPPED,
          });
          expect(listedAfter(world, "stop-1")).toEqual([row]);
          world.endTask(STEP, status);
          expect(world.ends(STEP)).toEqual(immediate);
          expect(isProcessRunning(shell.pid)).toBe(true);
          // A failure after the signal is the signal's doing, and reads stopped once the watch confirms the group gone;
          // a success is the command's own. The watch never adds a second end.
          endGroup();
          await waitUntil(() => stopLogs(world, "stop-1").length > 1, "the watch seeing the command gone");
          await Bun.sleep(DRAWN_MS);
          expect(world.ends(STEP)).toEqual([reads]);
          expect(stopLogs(world, "stop-1")).toEqual([
            logLine({ event: "answered", rest: "outcome=pending reply=error" }),
            logLine({ event: "settled", rest: "outcome=seen_ended" }),
          ]);
          // What the command was is in no line of the log.
          expect(world.logs.join("\n")).not.toMatch(COMMAND_WORDS);
        } finally {
          endGroup();
        }
      },
      { observeMs: AT_ONCE_MS },
    );
  },
);

test("a stop whose connection closed before the command was seen to end never ends the task itself", async () => {
  await inSessionScene(
    async (world) => {
      const shell = await served(world, { callId: "call-a", step: STEP, command: COUNTING });
      const endGroup = ownGroup(process, shell);
      try {
        await heard(shell).until("ready");
        await world.stop(taskRowId(world.emitted, taskOf(STEP)), "stop-1");
        expect(replied(world, "stop-1")).toMatchObject({ subtype: "error", error: NOT_YET_STOPPED });
        world.closeStops();
        await waitUntil(() => stopLogs(world, "stop-1").length > 1, "the watch ending with its connection");
        endGroup();
        await shell.exited;
        // The command has ended, its group gone and not its leader alone, before what its end drew is looked at.
        await untilGroupGone(process, shell.pid);
        await Bun.sleep(DRAWN_MS);
        expect(world.ends(STEP)).toEqual([]);
        expect(stopLogs(world, "stop-1")[1]).toBe(
          logLine({ event: "settled", rest: "outcome=connection_closed" }),
        );
      } finally {
        endGroup();
      }
    },
    { observeMs: AT_ONCE_MS },
  );
});

/** Every key of a frame, and every number in it, at any depth. */
function partsOf(value: JsonValue | undefined): {
  readonly keys: readonly string[];
  readonly numbers: readonly number[];
} {
  if (typeof value === "number") {
    return { keys: [], numbers: [value] };
  }
  let inner: readonly (JsonValue | undefined)[] = [];
  let keys: readonly string[] = [];
  if (Array.isArray(value)) {
    inner = value;
  } else if (isJsonRecord(value)) {
    inner = Object.values(value);
    keys = Object.keys(value);
  }
  const parts = inner.map(partsOf);
  return {
    keys: [...keys, ...parts.flatMap((part) => part.keys)],
    numbers: parts.flatMap((part) => part.numbers),
  };
}

test("no frame of a command's row, from its start to its stop, names a process", async () => {
  await inSessionScene(async (world) => {
    const shell = await served(world, { callId: "call-a", step: STEP, command: COMMAND });
    await waitReady(shell);
    await world.stop(taskRowId(world.emitted, taskOf(STEP)), "stop-1");
    expect(replied(world, "stop-1")).toMatchObject({ subtype: "success" });
    expect(world.ends(STEP)).toEqual(["stopped"]);
    const rowFrames = world.emitted.filter(
      (line) => line.type === "system" && ROW_FRAME.test(String(line.subtype)),
    );
    expect(rowFrames.map((line) => line.subtype)).toEqual(
      expect.arrayContaining(["task_started", "task_notification", "background_tasks_changed"]),
    );
    // Desktop's low-memory tracker may end the `shell_pid` a row gives it.
    const parts = rowFrames.map(partsOf);
    expect(parts.flatMap((part) => part.keys).filter((key) => NAMES_A_PID.test(key))).toEqual([]);
    expect(parts.flatMap((part) => part.numbers)).not.toContain(shell.pid);
  });
});
