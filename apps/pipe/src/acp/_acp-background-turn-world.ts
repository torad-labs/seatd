import { manualPipeTimer } from "../pipe/_manual-pipe-timer.ts";
import { resultsOf, type TranscriptLines, transcriptLines } from "./_acp-background-turn-scene.ts";
import { MODEL_START_MS } from "./_acp-model-config.ts";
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
 * in the background. The turn's waits run on a manual clock: no test here depends on how fast the machine is. `quiet`
 * lets the translator read all it was sent, then moves the clock two settle waits on, the bound in which a reply
 * nothing further follows has ended the turn, and lets the translator act on that.
 */

const SHORT_SETTLE_MS = 2000;
/** Two settle waits: once nothing further arrives, a turn `agy` replied in has ended by then. */
const QUIET_MS: number = 2 * SHORT_SETTLE_MS;
/** The event loop's turns with nothing new written that say the translator has read all it was sent. */
const CALM_ROUNDS = 20;
/** More turns than reading anything a test sends takes; past this, `settled` gives up waiting for calm. */
const MAX_ROUNDS = 5000;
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
  const turnTimer = manualPipeTimer(MODEL_START_MS);
  const world = await startTurn(agy, { firstPrompt, canSteerTurns: true, replySettleMs, turnTimer });
  return { world, lines: transcriptLines() };
}

/** Yields to the event loop until the translator writes nothing more: it has read what it was sent. */
async function settled(world: SteerWorld): Promise<void> {
  let seen = world.harness.emitted.length;
  let calm = 0;
  for (let round = 0; calm < CALM_ROUNDS && round < MAX_ROUNDS; round += 1) {
    await new Promise<void>((resolve: () => void): void => {
      setImmediate(resolve);
    });
    calm += 1;
    if (world.harness.emitted.length !== seen) {
      seen = world.harness.emitted.length;
      calm = 0;
    }
  }
}

/** Nothing further arrives: the translator reads what it has, the turn's clock moves `QUIET_MS` on, and it acts. */
async function quiet(world: SteerWorld, milliseconds: number = QUIET_MS): Promise<void> {
  await settled(world);
  world.turnTimer?.advance(milliseconds);
  await settled(world);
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
  await quiet(world);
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
export {
  cardRequests,
  closeTurn,
  nextMessageGoesIn,
  openTurn,
  QUIET_MS,
  quiet,
  SHORT_SETTLE_MS,
  STILL_RUNNING,
  settled,
};
