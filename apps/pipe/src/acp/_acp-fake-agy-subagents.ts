import { askHooks } from "./_acp-fake-agy-hooks.ts";
import { endCall } from "./_acp-fake-agy-jobs.ts";
import type { Json, JsonObject } from "./_acp-fake-agy-json.ts";
import { openTranscript, recordNext, recordSystem } from "./_acp-fake-agy-turns.ts";
import { complain, type Subagent, type World } from "./_acp-fake-agy-wire.adapter.ts";

/*
 * The subagents the stand-in `agy` runs (`_acp-fake-agy.adapter.ts`). A subagent is a conversation of its own, named in
 * the result of the call that started it, and it runs the same hooks. A hook tells it to go no further when it takes its
 * next step, and its `Stop` hook then says that it ended; one the model killed says nothing. The conversation that
 * started it is told nothing, since a subagent reports only by a message it sends. When it takes that step is the
 * test's to say, unless it is busy, which goes on by itself.
 */

const BUSY_STEP_MS = 50;

/** Its next model call: told to go no further, it ends. One that ended says so once more. */
async function takeSubagentStep(world: World, subagent: Subagent): Promise<void> {
  const about = { conversationId: subagent.conversation };
  if (subagent.timesEnded === 0) {
    const reply = await askHooks(world, "PreInvocation", about);
    if (reply.terminationBehavior !== "terminate") {
      return;
    }
    subagent.timesStopped += 1;
  }
  await askHooks(world, "Stop", { ...about, fullyIdle: true });
  subagent.timesEnded += 1;
}

/** The subagent works until it is told to end, and says twice that it did. */
async function workOn(world: World, subagent: Subagent): Promise<void> {
  while (subagent.timesEnded === 0) {
    await Bun.sleep(BUSY_STEP_MS);
    await takeSubagentStep(world, subagent);
  }
  await takeSubagentStep(world, subagent);
}

/** The call at `step` started a subagent, whose first model call follows. */
async function startSubagent(
  world: World,
  how: {
    readonly step: number;
    readonly conversation: string;
    readonly prompt: string;
    readonly isBusy: boolean;
  },
): Promise<void> {
  const { step, conversation, prompt } = how;
  openTranscript(world, conversation);
  recordSystem(world, "SYSTEM", `[Message] sender=${world.conversation} content=${prompt}`, conversation);
  recordNext(world, { source: "MODEL", type: "PLANNER_RESPONSE", content: "Working on it." }, conversation);
  const named = JSON.stringify({ conversationId: conversation }, null, 2);
  endCall(world, { step, status: "DONE", text: `Created the following subagent:\n${named}` });
  const subagent: Subagent = { conversation, timesStopped: 0, timesEnded: 0 };
  world.subagents.set(conversation, subagent);
  await takeSubagentStep(world, subagent);
  if (how.isBusy) {
    workOn(world, subagent).catch((error: unknown) => complain(`lost a subagent: ${String(error)}`));
  }
}

/** What became of each subagent, for the `state` cue. */
function subagentsOf(world: World): Json {
  return [...world.subagents.values()].map((subagent): JsonObject => ({ ...subagent }));
}

export { startSubagent, subagentsOf, takeSubagentStep };
