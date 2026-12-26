import { expect, test } from "bun:test";
import { controlLine, findControlReply } from "../acp/_acp-fake.ts";
import { waitUntil } from "../acp/_acp-wait.ts";
import type { JsonRecord } from "../acp/acp.types.ts";
import { wireObject } from "../acp/acp-json.policy.ts";
import {
  type CodexEventsWorld,
  notifyFrom,
  openCodexWorld,
  resultsOf,
  userLine,
} from "./_codex-events-world.ts";
import { createFakeCodex, type FakeCodex } from "./_codex-fake-server.ts";
import type { TerminalEnd } from "./codex-running.types.ts";

/*
 * Desktop's `stop_task` while a Codex turn runs: one command is ended by its terminal and the turn goes on, however
 * often Stop is pressed and whenever Codex says the command ended. Its row ends as what was seen of its processes says.
 * Work with no terminal is `codex-stop-step.service.test.ts`. Codex's app-server and the host's processes are the fakes.
 */

const COMMAND = { id: "cmd-1", type: "commandExecution", command: "bun test", processId: "4242" };
const KILLED: JsonRecord = { item: { ...COMMAND, status: "failed", exitCode: -1, aggregatedOutput: "half" } };

interface Scene {
  readonly server: FakeCodex;
  readonly world: CodexEventsWorld;
  /** Settles what is seen of the command once Codex was asked to end it. */
  seen(end: TerminalEnd): void;
}

/** A turn that runs `step`; what is seen of the command asked to stop waits for the test. */
async function running(step: JsonRecord, of: JsonRecord = {}): Promise<Scene> {
  const outcome = Promise.withResolvers<TerminalEnd>();
  const server = createFakeCodex((method) => {
    if (method === "thread/start") {
      return { kind: "result", result: { thread: { id: "thread-1" } } };
    }
    if (method === "turn/start") {
      return { kind: "result", result: { turn: { id: "turn-1" } } };
    }
    return { kind: "result", result: { terminated: true } };
  });
  Object.assign(server.connection, {
    endTerminal: async (terminate: () => Promise<boolean>): Promise<TerminalEnd> => {
      await terminate();
      return await outcome.promise;
    },
  });
  const world = await openCodexWorld([server]);
  world.stdin.push(userLine("u-1", "Run the tests"));
  await waitUntil(() => server.hasStarted("turn-1"), "turn started");
  notifyFrom(server, "item/started", { ...of, item: { ...step, status: "inProgress" } });
  await waitUntil(() => world.emitted.some((line) => line.subtype === "task_started"), "the row shown");
  return { server, world, seen: outcome.resolve };
}

function pressStop({ world }: Scene, requestId: string, task = "cmd-1"): void {
  const request = wireObject([
    ["subtype", "stop_task"],
    ["task_id", task],
  ]);
  world.stdin.push(controlLine(requestId, request));
}

async function answerTo({ world }: Scene, requestId: string): Promise<JsonRecord | undefined> {
  await waitUntil(() => findControlReply(world.emitted, requestId) !== undefined, `${requestId} answered`);
  return findControlReply(world.emitted, requestId);
}

function terminalsEnded({ server }: Scene): readonly JsonRecord[] {
  return server.calls.filter(({ method }) => method.endsWith("/terminate")).map(({ params }) => params);
}

function rowEndsOf({ world }: Scene): readonly unknown[] {
  return world.emitted.filter((line) => line.subtype === "task_notification").map((line) => line.status);
}

/** The turn goes on to its own end, and whether it was still its own to reach: the stop of a command never ends it. */
async function finishTurn({ server, world }: Scene): Promise<boolean> {
  const isUntouched =
    resultsOf(world).length === 0 && !server.calls.some(({ method }) => method === "turn/interrupt");
  notifyFrom(server, "turn/completed", { turn: { id: "turn-1", status: "completed" } });
  await waitUntil(() => resultsOf(world).length === 1, "turn over");
  world.stdin.end();
  await world.running;
  return isUntouched && resultsOf(world)[0]?.is_error === false;
}

test("Stop ends one command of the running turn, whether Codex tells of its end before or after it is seen", async () => {
  for (const isToldFirst of [true, false]) {
    const scene = await running(COMMAND);
    const presses = ["stop-1", "stop-2"];
    pressStop(scene, "stop-1");
    pressStop(scene, "stop-2");
    await waitUntil(() => terminalsEnded(scene).length > 0, "Codex asked to end the terminal");
    if (isToldFirst) {
      notifyFrom(scene.server, "item/completed", KILLED);
      await waitUntil(
        () => JSON.stringify(scene.world.emitted).includes('"content":"half"'),
        "the call over",
      );
      // A stop pressed once Codex told the end, while the first is still being seen through, is that stop.
      pressStop(scene, "stop-3");
      presses.push("stop-3");
    }
    scene.seen("ended");
    for (const press of presses) {
      expect(await answerTo(scene, press)).toMatchObject({ response: { subtype: "success" } });
    }
    if (!isToldFirst) {
      notifyFrom(scene.server, "item/completed", KILLED);
      await waitUntil(() => rowEndsOf(scene).length > 0, "the row over");
    }
    // Codex saying it again ends nothing twice.
    notifyFrom(scene.server, "item/completed", KILLED);
    expect(await finishTurn(scene)).toBe(true);
    expect(terminalsEnded(scene)).toEqual([{ threadId: "thread-1", processId: "4242" }]);
    expect(rowEndsOf(scene)).toEqual(["stopped"]);
    // The call keeps the result Codex gave it.
    expect(JSON.stringify(scene.world.emitted)).toContain('"content":"half"');
  }
});

test("a command that ended by itself as it was stopped is over as it said, and one still running stays shown", async () => {
  const over = await running(COMMAND);
  pressStop(over, "stop-1");
  await waitUntil(() => terminalsEnded(over).length > 0, "Codex asked");
  notifyFrom(over.server, "item/completed", { item: { ...COMMAND, status: "completed", exitCode: 0 } });
  over.seen("refused");
  expect(await answerTo(over, "stop-1")).toMatchObject({
    response: { subtype: "success" },
  });
  expect(await finishTurn(over)).toBe(true);
  expect(rowEndsOf(over)).toEqual(["completed"]);

  const alive = await running(COMMAND);
  pressStop(alive, "stop-1");
  alive.seen("running");
  expect(await answerTo(alive, "stop-1")).toMatchObject({
    response: { subtype: "success" },
  });
  expect(rowEndsOf(alive)).toEqual([]);
  // Success has Desktop drop the row, so a command still running is listed again after it.
  const answered = alive.world.emitted.findIndex((line) => line.type === "control_response");
  await waitUntil(
    () => alive.world.emitted.slice(answered).some((line) => line.subtype === "background_tasks_changed"),
    "the row listed again",
  );
  notifyFrom(alive.server, "item/completed", { item: { ...COMMAND, status: "completed", exitCode: 0 } });
  expect(await finishTurn(alive)).toBe(true);
  expect(rowEndsOf(alive)).toEqual(["completed"]);
});

test("a command whose turn ends while it is being stopped ends as the task the turn left", async () => {
  const scene = await running(COMMAND);
  pressStop(scene, "stop-1");
  await waitUntil(() => terminalsEnded(scene).length > 0, "Codex asked");
  notifyFrom(scene.server, "turn/completed", { turn: { id: "turn-1", status: "completed" } });
  await waitUntil(() => resultsOf(scene.world).length === 1, "turn over");
  scene.seen("ended");
  expect(await answerTo(scene, "stop-1")).toMatchObject({ response: { subtype: "success" } });
  scene.world.stdin.end();
  await scene.world.running;
  expect(rowEndsOf(scene).at(-1)).toBe("stopped");
});

test("a command Codex reports failed while it is being stopped ends as what was seen of it, never as stopped on its word", async () => {
  for (const isTurnOver of [false, true]) {
    for (const [end, ends] of [
      ["refused", ["failed"]],
      ["running", []],
      ["unseen", []],
    ] as const) {
      const scene = await running(COMMAND);
      pressStop(scene, "stop-1");
      await waitUntil(() => terminalsEnded(scene).length > 0, "Codex asked");
      notifyFrom(scene.server, "item/completed", KILLED);
      await waitUntil(
        () => JSON.stringify(scene.world.emitted).includes('"content":"half"'),
        "the call over",
      );
      expect(rowEndsOf(scene), end).toEqual([]);
      if (isTurnOver) {
        notifyFrom(scene.server, "turn/completed", { turn: { id: "turn-1", status: "completed" } });
        await waitUntil(() => resultsOf(scene.world).length === 1, "turn over");
      }
      const before = rowEndsOf(scene).length;
      scene.seen(end);
      expect(await answerTo(scene, "stop-1"), end).toMatchObject({
        response: { subtype: "success" },
      });
      expect(rowEndsOf(scene).slice(before), `${end}, turn over: ${isTurnOver}`).toEqual([...ends]);
      if (!isTurnOver) {
        await finishTurn(scene);
      }
      scene.world.stdin.end();
      await scene.world.running;
      expect(rowEndsOf(scene), end).not.toContain("stopped");
    }
  }
});

test("a subagent's command is ended in the subagent's own thread, in the turn and after it", async () => {
  const of = { threadId: "thread-child", turnId: "turn-child" };
  for (const isTurnOver of [false, true]) {
    const scene = await running(COMMAND, of);
    let task = "cmd-1";
    if (isTurnOver) {
      notifyFrom(scene.server, "turn/completed", { turn: { id: "turn-1", status: "completed" } });
      await waitUntil(() => resultsOf(scene.world).length === 1, "turn over");
      task = "thread-child/task-4242";
    }
    scene.seen("ended");
    pressStop(scene, "stop-1", task);
    expect(await answerTo(scene, "stop-1")).toMatchObject({ response: { subtype: "success" } });
    expect(terminalsEnded(scene)).toEqual([{ threadId: "thread-child", processId: "4242" }]);
    notifyFrom(scene.server, "item/completed", { ...of, ...KILLED });
    if (!isTurnOver) {
      await finishTurn(scene);
    }
    scene.world.stdin.end();
    await scene.world.running;
    expect(rowEndsOf(scene).at(-1)).toBe("stopped");
  }
});

test("Stop on a task that does not run is no error", async () => {
  const scene = await running(COMMAND);
  pressStop(scene, "stop-1", "gone");
  expect(await answerTo(scene, "stop-1")).toMatchObject({
    response: { subtype: "success" },
  });
  expect(await finishTurn(scene)).toBe(true);
});
