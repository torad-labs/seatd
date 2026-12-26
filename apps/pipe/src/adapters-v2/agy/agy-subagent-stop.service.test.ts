import { expect, test } from "bun:test";
import type { WakeupTranscriptStep } from "../../acp/acp.types.ts";
import { wireObject } from "../../acp/acp-json.policy.ts";
import { CARBON, NEON, programAt, TASK } from "./_agy-hand-over-scene.ts";
import { CHILD, COMMAND, givenTo, leftRunning, planner, settled } from "./_agy-pipe-records.ts";
import { AgyWorld, ROOT } from "./_agy-pipe-world.ts";

/*
 * What ends a subagent that takes no step (`agy-hand-over.service.ts`): its process, when that runs nothing else or
 * the person has it ended with the rest, and `agy`'s own kill of it, which no hook tells.
 */

const SIBLING = "conversation-3";
const SPAWN = { id: "spawn-1", name: "invoke_subagent", input: {} };
const SPAWN_STEP = 1;
const SPAWN_REPLY_STEP = 2;
const KILL_STEP = 7;

type Result = Extract<WakeupTranscriptStep, { readonly kind: "tool_result" }>;

function done(stepIndex: number, content: string): Result {
  return {
    kind: "tool_result",
    stepIndex,
    status: "DONE",
    content,
    backgroundTaskId: undefined,
    backgroundDescription: undefined,
  };
}

/** `agy` waits, its turn over, for a subagent that is in the middle of a long answer. */
async function helperAtWork(): Promise<{ readonly agy: AgyWorld; readonly held: { reply: unknown } }> {
  const agy = new AgyWorld({ model: NEON });
  await agy.pipe.open(undefined);
  agy.give("ask a helper");
  await agy.hook("PreInvocation");
  await agy.hook("PreToolUse", { call: SPAWN, step: SPAWN_STEP });
  agy.pipe.decide(SPAWN.id, { kind: "allow" });
  agy.unread.push(
    { ...done(SPAWN_STEP, "Created."), subagentConversationId: CHILD },
    planner(SPAWN_REPLY_STEP, "It is at work."),
  );
  await agy.hook("PreInvocation", { conversation: CHILD });
  const held = await agy.hook("Stop");
  return { agy, held };
}

const SPAWN_CANCELLED = expect.objectContaining({ kind: "result", id: SPAWN.id, status: "cancelled" });

test("a subagent that is all its agy runs is stopped at once with the process, and the conversation goes on in the next", async () => {
  const { agy } = await helperAtWork();
  expect(agy.pipe.handOver.stopSubagent(CHILD)).toBe(true);
  expect(programAt(agy, 0).isInterrupted).toBe(true);
  expect(agy.events).toContainEqual(SPAWN_CANCELLED);
  await settled();
  expect(agy.losses).toBe(0);

  agy.give("go on without it");
  await settled();
  expect(programAt(agy, 1).conversation).toBe(ROOT);
  expect(givenTo(agy)).toEqual(["ask a helper", "go on without it"]);
  expect(JSON.stringify((await agy.hook("PreInvocation")).reply)).toContain(CHILD);
  expect(agy.pipe.handOver.stopSubagent(CHILD)).toBe(false);
});

test("a subagent whose call waits for leave is refused it and ends, and nobody is asked any more", async () => {
  const { agy } = await helperAtWork();
  const call = await agy.hook("PreToolUse", { conversation: CHILD, call: COMMAND, step: 1 });
  agy.pipe.handOver.stopSubagent(CHILD);
  expect(call.reply?.decision).toBe("deny");
  expect(agy.events).toContainEqual({ kind: "withdrawn", id: COMMAND.id });
  expect(agy.events).toContainEqual(SPAWN_CANCELLED);
});

test("beside another subagent, or in a turn, the process goes on, and the place of the subagent says why", async () => {
  const { agy } = await helperAtWork();
  await agy.hook("PreInvocation", { conversation: SIBLING });
  expect(agy.pipe.handOver.stopSubagent(CHILD)).toBe(true);
  expect(programAt(agy, 0).isInterrupted).toBe(false);
  const place = { beside: [SIBLING], isInTurn: false, isParked: false };
  expect(agy.pipe.handOver.placeOf(CHILD)).toEqual(place);

  agy.give("something else");
  await agy.hook("PreInvocation");
  expect(agy.pipe.handOver.placeOf(CHILD)).toEqual({ ...place, isInTurn: true });
});

test("a subagent agy killed with its own tool is over once the call has its result, though no hook says so", async () => {
  const { agy } = await helperAtWork();
  await agy.hook("PreInvocation", { conversation: SIBLING });
  agy.pipe.handOver.stopSubagent(CHILD);
  agy.pipe.handOver.act("End the helper.");
  await agy.hook("PreInvocation");
  const input = wireObject([
    ["Action", "kill"],
    ["ConversationIds", [CHILD]],
  ]);
  const call = { id: "kill-1", name: "manage_subagents", input };
  await agy.hook("PreToolUse", { call, step: KILL_STEP });
  expect(agy.pipe.handOver.placeOf(CHILD)).toBeDefined();
  agy.unread.push(done(KILL_STEP, "Successfully killed 1 subagent(s) and their descendants."));
  const held = await agy.hook("Stop");
  expect(agy.pipe.handOver.placeOf(CHILD)).toBeUndefined();
  expect(held.reply).toBeUndefined();

  // The other one is all that is left, and `agy` goes on once it is done.
  await agy.hook("Stop", { conversation: SIBLING, isIdle: true });
  expect(held.reply).toEqual({ decision: "" });
});

test("a subagent alone in an agy that left the conversation is stopped with that process, and the new one goes on", async () => {
  const { agy } = await helperAtWork();
  agy.pipe.configure({ model: CARBON });
  agy.give("write a poem");
  await settled();
  expect(agy.pipe.handOver.stopSubagent(CHILD)).toBe(true);
  expect(programAt(agy, 0).isKilled).toBe(true);
  expect(programAt(agy, 1).isInterrupted).toBe(false);
  expect(agy.events).toContainEqual(SPAWN_CANCELLED);
  await agy.look();
  // Nobody has to be told that it was lost: the person ended it.
  expect(givenTo(agy)).toEqual(["ask a helper", "write a poem"]);
});

test("ended with its process as the person chose, it takes the command beside it along, which is told once seen gone", async () => {
  const { agy } = await leftRunning();
  const command = Promise.withResolvers<boolean>();
  agy.commands.set(COMMAND.id, command);
  await agy.hook("PreInvocation", { conversation: CHILD });
  expect(agy.pipe.handOver.stopSubagent(CHILD)).toBe(true);
  expect(programAt(agy, 0).isInterrupted).toBe(false);

  const ended: string[] = [];
  agy.pipe.handOver.endWithProcess(CHILD, (task) => {
    ended.push(task);
  });
  expect(programAt(agy, 0).isInterrupted).toBe(true);
  expect(agy.stoppedCalls).toEqual([COMMAND.id]);
  await settled();
  expect(ended).toEqual([]);
  command.resolve(true);
  await settled();
  expect(ended).toEqual([TASK]);
});

test("a subagent stopped before its first step ends at that step", async () => {
  const agy = new AgyWorld();
  await agy.pipe.open(undefined);
  agy.give("ask a helper");
  expect(agy.pipe.handOver.stopSubagent(CHILD)).toBe(false);
  expect((await agy.hook("PreInvocation", { conversation: CHILD })).reply).toEqual({
    terminationBehavior: "terminate",
  });
});
