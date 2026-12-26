import { expect, test } from "bun:test";
import { controlLine, findControlReply } from "../acp/_acp-fake.ts";
import { waitUntil } from "../acp/_acp-wait.ts";
import type { JsonRecord } from "../acp/acp.types.ts";
import { wireObject } from "../acp/acp-json.policy.ts";
import { answer, askedOf, onlyAsk, type Scene, withdrawnIn, working } from "./_codex-asks-world.ts";
import { notifyFrom, resultsOf } from "./_codex-events-world.ts";

/*
 * Desktop's `stop_task` for a step with no terminal of its own, which Codex stops only with its turn: the person is
 * asked, and only their choice stops the turn that runs it. Codex's app-server is the fake at the edge.
 */

const WAITING = { id: "step-1", type: "collabAgentToolCall", tool: "wait" };
const UNNUMBERED = { id: "step-1", type: "commandExecution", command: "bun test", processId: null };
const OWN = { threadId: "thread-1", turnId: "turn-1" };
const SUBAGENTS = { threadId: "thread-child", turnId: "turn-child" };
const STOP = "This can only stop with the whole turn. Stop the turn?";
const STOP_SUBAGENTS = "This can only stop with the whole turn of the subagent that runs it. Stop that turn?";

/** A turn in which `step` runs, in the turn `of`. */
async function stepping(step: JsonRecord, of: JsonRecord): Promise<Scene> {
  const scene = await working("bypassPermissions");
  notifyFrom(scene.server, "item/started", { ...of, item: { ...step, status: "inProgress" } });
  await waitUntil(() => scene.world.emitted.some((line) => line.subtype === "task_started"), "the row shown");
  return scene;
}

function pressStop({ world }: Scene, requestId: string): void {
  const request = wireObject([
    ["subtype", "stop_task"],
    ["task_id", "step-1"],
  ]);
  world.stdin.push(controlLine(requestId, request));
}

async function answerTo({ world }: Scene, requestId: string): Promise<JsonRecord | undefined> {
  await waitUntil(() => findControlReply(world.emitted, requestId) !== undefined, `${requestId} answered`);
  return findControlReply(world.emitted, requestId);
}

function choose(scene: Scene, id: string, question: string, choice: string): void {
  answer(scene, id, { behavior: "allow", updatedInput: { answers: { [question]: choice } } });
}

function interruptsOf({ server }: Scene): readonly JsonRecord[] {
  return server.calls.filter(({ method }) => method === "turn/interrupt").map(({ params }) => params);
}

function rowEndsOf({ world }: Scene): readonly unknown[] {
  return world.emitted.filter((line) => line.subtype === "task_notification").map((line) => line.status);
}

async function finish(scene: Scene, status: string): Promise<void> {
  notifyFrom(scene.server, "turn/completed", { threadId: "thread-1", turn: { id: "turn-1", status } });
  await waitUntil(() => resultsOf(scene.world).length === 1, "turn over");
  scene.world.stdin.end();
  await scene.world.running;
}

test("the person who chooses to stop the turn stops the one that runs the step, and every press is answered", async () => {
  for (const step of [WAITING, UNNUMBERED]) {
    for (const [of, question] of [
      [OWN, STOP],
      [SUBAGENTS, STOP_SUBAGENTS],
    ] as const) {
      const scene = await stepping(step, of);
      pressStop(scene, "stop-1");
      pressStop(scene, "stop-2");
      const { id, request } = await onlyAsk(scene);
      expect(request).toMatchObject({ input: { questions: [{ question }] } });
      expect(interruptsOf(scene)).toEqual([]);
      choose(scene, id, question, "Stop the turn");
      for (const press of ["stop-1", "stop-2"]) {
        expect(await answerTo(scene, press)).toMatchObject({ response: { subtype: "success" } });
      }
      await waitUntil(() => interruptsOf(scene).length === 1, "the turn stopped");
      expect(interruptsOf(scene)).toEqual([of]);
      let status = "completed";
      if (of === OWN) {
        status = "interrupted";
      }
      await finish(scene, status);
      expect(rowEndsOf(scene), `${step.type} of ${of.threadId}`).toEqual(["stopped"]);
    }
  }
});

test("a note beside the choice to stop the turn still stops it", async () => {
  const scene = await stepping(WAITING, OWN);
  pressStop(scene, "stop-1");
  const { id } = await onlyAsk(scene);
  const annotations = { [STOP]: { notes: "it hangs" } };
  answer(scene, id, {
    behavior: "allow",
    updatedInput: { answers: { [STOP]: "Stop the turn" }, annotations },
  });
  expect(await answerTo(scene, "stop-1")).toMatchObject({ response: { subtype: "success" } });
  await waitUntil(() => interruptsOf(scene).length === 1, "the turn stopped");
  expect(interruptsOf(scene)).toEqual([OWN]);
  await finish(scene, "interrupted");
});

test("a turn the person does not choose to stop goes on, and Stop can ask again", async () => {
  const scene = await stepping(WAITING, OWN);
  pressStop(scene, "stop-1");
  const { id } = await onlyAsk(scene);
  choose(scene, id, STOP, "Leave it running");
  expect(await answerTo(scene, "stop-1")).toMatchObject({
    response: { subtype: "success" },
  });
  // Success has Desktop drop the row, before the person has chosen: it is told what still runs.
  expect(scene.world.emitted.some((line) => line.subtype === "background_tasks_changed")).toBe(true);
  expect(rowEndsOf(scene)).toEqual([]);
  pressStop(scene, "stop-2");
  await waitUntil(() => askedOf(scene).length === 2, "asked again");
  await finish(scene, "completed");
  expect(interruptsOf(scene)).toEqual([]);
});

test("a step that ends while the person is asked takes the question back, and a late choice stops nothing", async () => {
  for (const [of, question] of [
    [OWN, STOP],
    [SUBAGENTS, STOP_SUBAGENTS],
  ] as const) {
    for (const end of ["step", "turn"]) {
      const scene = await stepping(WAITING, of);
      pressStop(scene, "stop-1");
      const { id } = await onlyAsk(scene);
      if (end === "step") {
        notifyFrom(scene.server, "item/completed", { ...of, item: { ...WAITING, status: "completed" } });
      } else {
        const turn = { id: of.turnId, status: "completed" };
        notifyFrom(scene.server, "turn/completed", { threadId: of.threadId, turn });
      }
      expect(await answerTo(scene, "stop-1"), `${end} of ${of.threadId}`).toMatchObject({
        response: { subtype: "success" },
      });
      await waitUntil(() => withdrawnIn(scene).length === 1, "the question taken back");
      expect(withdrawnIn(scene)).toEqual([id]);
      choose(scene, id, question, "Stop the turn");
      await finish(scene, "completed");
      expect(interruptsOf(scene)).toEqual([]);
    }
  }
});

test("a step whose turn was stopped under it is over", async () => {
  const scene = await stepping(WAITING, OWN);
  scene.world.stdin.push(controlLine("stop", { subtype: "interrupt" }));
  await finish(scene, "interrupted");
  expect(rowEndsOf(scene)).toEqual(["stopped"]);
});
