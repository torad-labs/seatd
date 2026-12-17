import { resultsOf, type TranscriptLines, transcriptLines } from "./_acp-background-turn-scene.ts";
import {
  createSteerableAgy,
  promptCalls,
  queueFollowUp,
  SETTLE_MS,
  type SteerWorld,
  startTurn,
} from "./_acp-steer-scene.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { AcpAnswer, JsonRecord } from "./acp.types.ts";

/*
 * A person's turn on a scripted `agy` with no launch witness, for the tests of where the turn ends while commands run
 * in the background. The reply's settle wait is short and real: with a call ACP still holds open at `agy`'s reply the
 * turn ends once it passes, whatever the call is still doing, and `QUIET_MS` is long past it.
 */

const SHORT_SETTLE_MS = 40;
/** Long past the settle wait: a turn the translator would end by now has ended. */
const QUIET_MS = 200;
/** What Desktop shows on a card whose call `agy` still ran when the turn ended. */
const STILL_RUNNING = "The turn ended while agy was still running this call.";

interface Turn {
  readonly world: SteerWorld;
  readonly lines: TranscriptLines;
}

/** A person's turn, `agy` given its prompt and seen to read it; `replySettleMs` is how long the reply settles. */
async function openTurn(replySettleMs: number = SHORT_SETTLE_MS): Promise<Turn> {
  const firstPrompt = Promise.withResolvers<AcpAnswer>();
  const agy = createSteerableAgy(firstPrompt, () => ({ kind: "result", result: { stopReason: "end_turn" } }));
  const world = await startTurn(agy, { firstPrompt, canSteerTurns: true, replySettleMs });
  return { world, lines: transcriptLines() };
}

async function closeTurn(world: SteerWorld): Promise<void> {
  world.firstPrompt.resolve({ kind: "result", result: { stopReason: "end_turn" } });
  await Bun.sleep(SETTLE_MS);
  world.stdin.end();
  await world.running;
}

/**
 * What a person sees after `agy` replied: the turn ended, and the message they send next is given to `agy`, though
 * `agy` still holds the turn's prompt. Says how many prompts `agy` was given by then: the turn's and that message's.
 */
async function nextMessageGoesIn(world: SteerWorld): Promise<number> {
  await waitUntil(() => resultsOf(world.harness.emitted).length === 1, "the turn's end at agy's reply");
  queueFollowUp(world);
  await waitUntil(() => promptCalls(world.agy).length === 2, "the next message given to agy");
  return promptCalls(world.agy).length;
}

/** The request ids of the cards Desktop was asked to show, in order. */
function cardRequests(emitted: readonly JsonRecord[]): readonly string[] {
  return emitted
    .filter((line) => line.type === "control_request" && JSON.stringify(line).includes('"can_use_tool"'))
    .map((line) => String(line.request_id));
}

export type { Turn };
export { cardRequests, closeTurn, nextMessageGoesIn, openTurn, QUIET_MS, SHORT_SETTLE_MS, STILL_RUNNING };
