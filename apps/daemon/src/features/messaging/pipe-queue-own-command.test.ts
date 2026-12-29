import { expect, test } from "bun:test";
import { type PipeQueueWorld, pipeQueueWorld } from "./_pipe-queue-world.ts";
import { type Listener, message } from "./_turn-queue-world.ts";

/*
 * A command Claude Code runs itself, as `/compact`. It queues and dequeues the message
 * within milliseconds and writes its record only once the command is over, minutes later (read from a real transcript
 * of December 25, 2026, where a Send now on such a message cancelled the compaction it asked for). The program's word
 * that it began the message says it does not wait.
 */

/** A `/compact` sent to an idle session: queued, begun, and with no record until `startDelayed`. */
async function compacting(): Promise<{ readonly world: PipeQueueWorld; readonly caller: Listener }> {
  const world = pipeQueueWorld();
  const caller = world.listener();
  world.session.delayNextStart();
  await world.send(message("m1", "/compact"), caller);
  return { world, caller };
}

test("a command that runs for minutes is entered as it begins and never held, and its record later adds nothing", async () => {
  const { world, caller } = await compacting();
  await world.tick(2);

  const entered = ["accepted", "entering", "entered", "settled"];
  expect(caller.receiptsOf("m1")).toEqual(entered);
  expect(caller.heard).toContainEqual({ id: "m1", receipt: "entered", seatWasIdle: true });

  world.session.startDelayed();
  await world.tick(2);
  expect(caller.receiptsOf("m1")).toEqual(entered);
});

test("a command whose line the launcher never confirmed is entered on the program's word that it began", async () => {
  const world = pipeQueueWorld();
  const caller = world.listener();
  world.session.setLauncher("unconfirmed");
  world.session.delayNextStart();
  await world.send(message("m1", "/compact"), caller);
  await world.tick(2);

  expect(caller.receiptsOf("m1")).toEqual(["accepted", "entering", "entered", "settled"]);
});

test("a message sent while the command runs is held until its own turn", async () => {
  const { world, caller } = await compacting();
  await world.tick(2);
  await world.send(message("m2", "and then this"), caller);
  await world.tick(2);
  expect(caller.receiptsOf("m2")).toEqual(["accepted", "entering", "held"]);

  world.session.startDelayed();
  world.session.endTurn();
  await world.tick();
  expect(caller.receiptsOf("m2")).toEqual(["accepted", "entering", "held", "entered", "settled"]);
});

test("a begun command satisfies Send now but cannot be withdrawn", async () => {
  for (const kind of ["now", "cancel"] as const) {
    const { world, caller } = await compacting();
    const asker = world.listener();

    await world.send({ kind, id: "m1" }, asker);

    const expected = {
      now: { now: "m1", receipt: "done" },
      cancel: { cancel: "m1", receipt: "refused", reason: "already-entered" },
    } as const;
    expect(asker.heard, kind).toEqual([expected[kind]]);
    expect(world.session.written(), kind).toHaveLength(1);
    expect(caller.receiptsOf("m1"), kind).toEqual(["accepted", "entering", "entered", "settled"]);
  }
});
