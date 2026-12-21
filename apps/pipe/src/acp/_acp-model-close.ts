import { END_TURN } from "./_acp-model-answers.ts";
import {
  closeInput,
  finishPrompt,
  isHolding,
  type ModelWorld,
  OWN_CARD_WAIT_MS,
  settle,
} from "./_acp-model-world.ts";

/**
 * Closes Desktop's input and lets the session end: `agy` finishes every prompt still open, as it would once its work
 * is done, and the clock passes any timer the session waits on, until the session promise settles or no prompt or
 * timer is left to finish it.
 */
async function closeAndSettle(world: ModelWorld): Promise<void> {
  closeInput(world);
  await settle(world);
  while (!world.end.isSettled) {
    if (isHolding(world)) {
      finishPrompt(world, END_TURN);
    } else if (world.timer.pending() > 0) {
      world.timer.advance(OWN_CARD_WAIT_MS);
    } else {
      break;
    }
    await settle(world);
  }
}

export { closeAndSettle };
