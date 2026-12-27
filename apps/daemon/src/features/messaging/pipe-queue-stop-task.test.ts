import { expect, test } from "bun:test";
import { pipeQueueWorld, queuedWorld } from "./_pipe-queue-world.ts";
import { queueWorld } from "./_turn-queue-world.ts";
import type { PipeTaskStop } from "./pipe-session.port.ts";

/*
 * Stopping one background task from the inbox (34-seat-inbox.md section 14): the program is asked, its answer is the
 * action's, and neither the running turn nor what waits behind it is touched.
 */

const TASK = "b1d5ag194";

test("a task stops while a turn runs, and the turn and the message behind it go on", async () => {
  const { world, caller } = await queuedWorld();
  const asker = world.listener();

  await world.send({ kind: "stopTask", task: TASK }, asker);

  expect(asker.heard).toEqual([{ stopTask: TASK, receipt: "done" }]);
  expect(world.session.written().at(-1)).toEqual({ kind: "stopTask", task: TASK });
  expect(world.session.isWorking()).toBe(true);
  expect(world.session.waiting()).toEqual(["Ship it after the docs"]);
  expect(caller.receiptsOf("m1").at(-1)).toBe("held");
});

test("a stop that was not confirmed is refused with a reason of its own and the words it came with", async () => {
  const world = pipeQueueWorld();
  const refusals: readonly (readonly [Exclude<PipeTaskStop["kind"], "stopped">, string])[] = [
    ["unsupported", "no-task-stop"],
    ["refused", "task-refused"],
    ["unsent", "task-stop-unsent"],
    ["unconfirmed", "task-stop-unconfirmed"],
  ];
  for (const [kind, reason] of refusals) {
    const asker = world.listener();
    world.session.stopTask = (): Promise<PipeTaskStop> => Promise.resolve({ kind, detail: `said ${kind}` });
    await world.send({ kind: "stopTask", task: TASK }, asker);
    expect(asker.heard, kind).toEqual([
      { stopTask: TASK, receipt: "refused", reason, detail: `said ${kind}` },
    ]);
  }
});

test("a session that ends before the program answered refuses the stop once, and refuses the next at once", async () => {
  const world = pipeQueueWorld();
  const asker = world.listener();
  const answer = Promise.withResolvers<PipeTaskStop>();
  world.session.stopTask = (): Promise<PipeTaskStop> => answer.promise;
  await world.send({ kind: "stopTask", task: TASK }, asker);
  expect(asker.heard).toEqual([]);

  world.queue.seatEnded("seat-gone");
  answer.resolve({ kind: "stopped" });
  await world.settle();
  await world.send({ kind: "stopTask", task: "another" }, asker);

  expect(asker.heard).toEqual([
    { stopTask: TASK, receipt: "refused", reason: "seat-gone" },
    { stopTask: "another", receipt: "refused", reason: "seat-gone" },
  ]);
});

test("a terminal seat refuses to stop one task and leaves its running turn alone", async () => {
  const world = queueWorld();
  world.entry.setActivity("working");
  const asker = world.listener();

  await world.send({ kind: "stopTask", task: TASK }, asker);

  expect(asker.heard).toEqual([
    {
      stopTask: TASK,
      receipt: "refused",
      reason: "no-task-stop",
      detail: expect.stringContaining("terminal"),
    },
  ]);
  expect(world.entry.interrupts()).toBe(0);
});
