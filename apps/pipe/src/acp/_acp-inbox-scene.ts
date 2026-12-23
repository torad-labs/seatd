import {
  createSteerableAgy,
  promptCalls,
  type SteerWorld,
  startTurn,
  transcriptRecords,
} from "./_acp-steer-scene.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { AgentAnswer, JsonRecord } from "./acp.types.ts";
import { stringField } from "./acp-json.policy.ts";

/*
 * The scene the seatd-message intake tests share: a message seatd sent to an `agy` seat starting a turn of its own,
 * and the record the bridge writes of what became of it, which is what its sender is told.
 */

const A = "5eed0000-0000-4000-8000-0000000000a1";
const B = "5eed0000-0000-4000-8000-0000000000b2";
const WORDS = "Also write a report";
const END: AgentAnswer = { kind: "result", result: { stopReason: "end_turn" } };
const SECOND = 2;
const THIRD = 3;
const REPLY_SETTLE_MS = 5;

function submit(world: SteerWorld, message: { readonly uuid?: string; readonly words?: string } = {}): void {
  world.stdin.push({
    type: "user",
    uuid: message.uuid ?? A,
    seatdInbox: true,
    message: { role: "user", content: message.words ?? WORDS },
  });
}

/** The verdicts the bridge recorded for the message, in order: what its sender is told. */
function removals(world: SteerWorld, uuid = A): readonly (string | undefined)[] {
  return transcriptRecords(world)
    .filter(
      (line) => line.type === "queue-operation" && line.operation === "remove" && line.commandUuid === uuid,
    )
    .map((line: JsonRecord) => stringField(line, "reason"));
}

function desktopResults(world: SteerWorld): number {
  return world.harness.emitted.filter((line) => line.type === "result").length;
}

async function close(world: SteerWorld): Promise<void> {
  world.stdin.end();
  await world.running;
}

interface SceneOptions {
  /** False when the first prompt's read is not shown: the test shows it later, or the bridge sees no reads. */
  readonly canSeeReads?: boolean;
  readonly words?: string;
  /** How long a message waits for its read after an answer that settles nothing. */
  readonly readSettleMs?: number;
}

/** An earlier turn has ended and the message starts a turn of its own, whose request `agy` holds open. */
async function standaloneInbox(options: SceneOptions = {}): Promise<{
  readonly world: SteerWorld;
  readonly submitted: PromiseWithResolvers<AgentAnswer>;
}> {
  const firstPrompt = Promise.withResolvers<AgentAnswer>();
  const submitted = Promise.withResolvers<AgentAnswer>();
  const agy = createSteerableAgy(firstPrompt, () => submitted.promise);
  const world = await startTurn(agy, {
    firstPrompt,
    canSteerTurns: true,
    replySettleMs: REPLY_SETTLE_MS,
    ...(options.canSeeReads !== undefined && { canSeeReads: options.canSeeReads }),
    ...(options.readSettleMs !== undefined && { readSettleMs: options.readSettleMs }),
  });
  firstPrompt.resolve(END);
  await waitUntil(() => desktopResults(world) === 1);
  submit(world, { ...(options.words !== undefined && { words: options.words }) });
  await waitUntil(() => promptCalls(agy).length === SECOND);
  return { world, submitted };
}

export {
  A,
  B,
  close,
  desktopResults,
  END,
  REPLY_SETTLE_MS,
  removals,
  SECOND,
  standaloneInbox,
  submit,
  THIRD,
  WORDS,
};
