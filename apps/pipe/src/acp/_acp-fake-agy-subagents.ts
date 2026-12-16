import { type Json, type JsonObject, textOf } from "./_acp-fake-agy-json.ts";
import { type Subagent, send, type World } from "./_acp-fake-agy-wire.adapter.ts";

/*
 * The subagents the stand-in `agy` runs (`_acp-fake-agy.adapter.ts`). A subagent is a conversation of its own that
 * `agy` names to the session over ACP, on the call that spawned it. The session cancels it with a `session/cancel`
 * that names that conversation, and only `agy` can tell that it ended. When and how often it tells is the test's
 * script: the moment it is cancelled, more than once, or never until the test cues it, which is also how an end is
 * told late or told again.
 *
 * It tells the end as the end of the spawning call, cancelled: the one ACP update every seatd-pipe reads as a
 * subagent's end. What Google's `agy` sends for a cancelled subagent has not been observed; this is the stand-in's
 * own choice, and a check that passes against it proves nothing of the live program.
 */

function update(world: World, body: JsonObject): void {
  send({ method: "session/update", params: { sessionId: world.sessionId ?? "", update: body } });
}

/** Tells the session, once, that the subagent has ended. */
function confirm(world: World, subagent: Subagent): void {
  subagent.confirmations += 1;
  update(world, { sessionUpdate: "tool_call_update", toolCallId: subagent.callId, status: "cancelled" });
}

/** A `session/cancel` came: the subagent run in the conversation it names does what the test scripted for it. */
function cancelSubagent(world: World, conversationId: string | undefined): void {
  const subagent = world.subagents.get(conversationId ?? "");
  if (subagent === undefined) {
    return;
  }
  subagent.cancels += 1;
  for (let told = 0; told < subagent.confirmsOnCancel; told += 1) {
    confirm(world, subagent);
  }
}

/** Runs a subagent from here on: names its conversation to the session, on the call that spawned it. */
function nameSubagent(world: World, subagent: Subagent): void {
  world.subagents.set(subagent.conversationId, subagent);
  update(world, {
    sessionUpdate: "tool_call_update",
    toolCallId: subagent.callId,
    status: "in_progress",
    rawOutput: { conversationId: subagent.conversationId },
  });
}

/** The cues that speak for a subagent: it begins to run under its name, and it tells its end now. */
function runSubagentCue(world: World, cue: JsonObject): JsonObject | undefined {
  const kind = textOf(cue, "cue");
  const conversationId = textOf(cue, "conversationId") ?? "";
  if (kind === "subagent" && typeof cue.confirmsOnCancel === "number") {
    const callId = textOf(cue, "callId") ?? "";
    const { confirmsOnCancel } = cue;
    nameSubagent(world, { callId, conversationId, confirmsOnCancel, cancels: 0, confirmations: 0 });
    return {};
  }
  if (kind === "confirm") {
    const subagent = world.subagents.get(conversationId);
    if (subagent === undefined) {
      return { error: `no subagent runs in ${conversationId}` };
    }
    confirm(world, subagent);
    return {};
  }
  return undefined;
}

/** What each subagent was sent and told, for the `state` cue. */
function subagentsOf(world: World): Json {
  return [...world.subagents.values()].map((subagent) => ({
    callId: subagent.callId,
    conversationId: subagent.conversationId,
    cancels: subagent.cancels,
    confirmations: subagent.confirmations,
  }));
}

export { cancelSubagent, runSubagentCue, subagentsOf };
