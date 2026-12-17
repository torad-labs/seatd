import { liveLaunch, OWN_CARD_WAIT_MS } from "./_acp-model-world.ts";
import { callStartSession, hangUpOldestStartSession } from "./_acp-session-quiet-bridge.ts";
import type { QuietRun } from "./_acp-session-quiet-run.ts";

/*
 * The quiet model's cards of the translator's own (`_acp-session-quiet-ops.ts`): `agy` asks Desktop to approve a
 * `start_session` call through the SDK bridge, hangs up a call still waiting, which aborts its card, or leaves one
 * unanswered for as long as such a card waits, so it times out. Either way the card closes with no answer from Desktop.
 */

function applyOwnCardOp(quiet: QuietRun, kind: "start_session" | "hang_up" | "outwait"): void {
  if (kind === "hang_up") {
    hangUpOldestStartSession(quiet.bridge);
  } else if (kind === "outwait") {
    quiet.clock.advance(OWN_CARD_WAIT_MS);
  } else {
    const launch = liveLaunch(quiet.run.world);
    if (launch !== undefined && launch.opening.length === 0) {
      callStartSession(quiet.bridge, launch.index);
    }
  }
}

export { applyOwnCardOp };
