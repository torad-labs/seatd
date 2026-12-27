import { expect, test } from "bun:test";
import { CARBON, COMMAND_STEP, LATER_REPLY_STEP, LATER_STEP, programAt } from "./_agy-hand-over-scene.ts";
import {
  CHILD,
  DONE,
  goingOnBesideCommand,
  leftRunning,
  over,
  planner,
  settled,
  text,
} from "./_agy-pipe-records.ts";
import { ROOT } from "./_agy-pipe-world.ts";

/* A command was running when the message arrived. The child's first hook may not have arrived yet. */

test("a message before any child hook wakes the command's owner and the late helper stays reachable", async () => {
  const { agy, held } = await leftRunning();
  agy.give("change direction");
  agy.give("keep the server");
  expect(held.reply?.decision).toBe("continue");
  await agy.hook("PreInvocation", { conversation: CHILD, from: 0 });
  const next = await agy.hook("PreInvocation", { from: 0 });
  expect(next.reply).toEqual({
    injectSteps: [{ userMessage: "change direction" }, { userMessage: "keep the server" }],
  });
  expect((await agy.hook("PreInvocation")).reply).toEqual({});
  expect(agy.pipe.handOver.placeOf(CHILD)?.beside).toEqual(["task-2"]);
  expect(agy.programs).toHaveLength(1);
});

test("a busy owner streams deltas and reconciles delayed pipe text with the transcript exactly once", async () => {
  const { agy, turn } = await goingOnBesideCommand();
  agy.give("keep going");
  expect((await agy.hook("PreInvocation")).reply).toEqual({ injectSteps: [{ userMessage: "keep going" }] });
  await agy.say(text(LATER_STEP, "one"));
  expect(agy.said()).toBe("one");
  agy.unread.push(planner(LATER_STEP, "one two"), planner(LATER_REPLY_STEP, " three"));
  const held = await agy.hook("Stop");
  expect((await turn).kind).toBe("done");
  expect(agy.said()).toBe("one two three");
  await agy.say(over(COMMAND_STEP));
  await agy.say(text(LATER_REPLY_STEP, " three"));
  expect(agy.said()).toBe("one two three");
  expect(held.reply).toEqual({ decision: "" });
  expect(agy.programs).toHaveLength(1);
});

test("settings never start a second writer and take effect after the original owner exits", async () => {
  const { agy, held } = await leftRunning();
  const first = programAt(agy, 0);
  first.isSlowToEnd = true;
  const settings = { model: CARBON, effort: "high", folders: ["/work"] };
  agy.pipe.configure(settings);
  const published: number[] = [];
  agy.pipe.turn.atIdle((): void => {
    published.push(agy.programs.length);
  });
  agy.give("status");
  expect(held.reply?.decision).toBe("continue");
  expect((await agy.hook("PreInvocation")).reply).toEqual({ injectSteps: [{ userMessage: "status" }] });
  await agy.say(over(COMMAND_STEP));
  await agy.hook("Stop", { isIdle: true });
  agy.give("next");
  expect(published).toEqual([]);
  await agy.say(DONE);
  expect(published).toEqual([1]);
  await settled();
  expect(first.isInterrupted).toBe(true);
  expect(agy.programs).toHaveLength(1);
  first.close();
  await settled();
  expect(programAt(agy, 1)).toMatchObject({ conversation: ROOT, settings, said: ["next"] });
  const stale = await agy.hook("PreInvocation", { from: 0 });
  expect(stale.reply).toEqual({ terminationBehavior: "terminate" });
});

test("a tool result identifies the helper before a hook and a late copy cannot resurrect it", async () => {
  const { agy } = await leftRunning();
  const spawn = {
    kind: "tool_result",
    stepIndex: LATER_STEP,
    status: "DONE",
    content: "Created.",
    subagentConversationId: CHILD,
    backgroundTaskId: undefined,
    backgroundDescription: undefined,
  } as const;
  agy.pipe.step(spawn);
  expect(agy.pipe.handOver.placeOf(CHILD)?.beside).toEqual(["task-2"]);
  await agy.hook("Stop", { conversation: CHILD, isIdle: true });
  agy.pipe.step(spawn);
  expect(agy.pipe.handOver.placeOf(CHILD)).toBeUndefined();
});
