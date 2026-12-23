import { controlLine, type createLineStream, findControlReply, type SessionHarness } from "./_acp-fake.ts";
import type { FakeAgy } from "./_acp-fake-connection.ts";
import type { createFakeWakeupWatch } from "./_acp-fake-stores.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { AgentAnswer, JsonRecord } from "./acp.types.ts";
import { wireObject } from "./acp-json.policy.ts";

/*
 * Desktop's side of the wire of one session scene (`_acp-launch-session-scene.ts`): what the person says and presses,
 * sent on the real session's input and answered on its output, with the turns `agy` holds open at the edge.
 */

/** The turns `agy` holds open, oldest first: each prompt it is sent begins one. */
type Turns = PromiseWithResolvers<AgentAnswer>[];

/** One session's wire: Desktop's side of it, and the turns and transcript `agy` answers it with. */
interface Wire {
  readonly harness: SessionHarness;
  readonly stdin: ReturnType<typeof createLineStream>;
  readonly agy: FakeAgy;
  readonly turns: Turns;
  readonly transcript: ReturnType<typeof createFakeWakeupWatch>;
}

/** The turn results Desktop was given. */
function resultsIn(emitted: readonly JsonRecord[]): number {
  return emitted.filter((line) => line.type === "result").length;
}

/** Desktop's `stop_task`, sent on the session's input and answered on its output. */
function stopOver(wire: Wire): (taskId: string, requestId?: string) => Promise<JsonRecord | undefined> {
  return async (taskId: string, id = `stop-${taskId}`): Promise<JsonRecord | undefined> => {
    wire.stdin.push(
      controlLine(
        id,
        wireObject([
          ["subtype", "stop_task"],
          ["task_id", taskId],
        ]),
      ),
    );
    await waitUntil(() => findControlReply(wire.harness.emitted, id) !== undefined, `the reply to ${id}`);
    return findControlReply(wire.harness.emitted, id);
  };
}

/** The person's messages, each held open by `agy` as a turn of its own. */
function sayOver(wire: Wire): (text: string) => Promise<void> {
  return async (text: string): Promise<void> => {
    const held = wire.turns.length;
    wire.stdin.push({ type: "user", uuid: `u-${held + 1}`, message: { role: "user", content: text } });
    await waitUntil(() => wire.turns.length > held, "agy taking the message");
  };
}

/** Desktop's interrupt of the open turn, which `agy` then ends as cancelled. */
function interruptOver(wire: Wire): () => Promise<void> {
  return async (): Promise<void> => {
    const ended = resultsIn(wire.harness.emitted);
    wire.stdin.push(controlLine(`interrupt-${ended}`, { subtype: "interrupt" }));
    await waitUntil(() => wire.agy.calls.some((call) => call.method === "stop"), "the cancel");
    wire.turns.at(-1)?.resolve({ kind: "result", result: { stopReason: "cancelled" } });
    await waitUntil(() => resultsIn(wire.harness.emitted) > ended, "the interrupted turn's end");
  };
}

export type { Turns, Wire };
export { interruptOver, sayOver, stopOver };
