import type { AcpAnswer } from "./acp.types.ts";
import type { TurnSteerState } from "./acp-turn-steer.types.ts";

/*
 * A turn whose opening message `agy` refused (at the door while waiting on a question the translator had not read, or
 * with any other refusal error) while a message steered into the turn was taken and answered (#89). Nothing gives the
 * opening message again, so the turn ends as the error its refusal is, never as the steered message's success: the
 * message `agy` refused is reported as one that did not run.
 */

/** Stands for the opening prompt's answer while `agy` has not given it yet. */
const UNSETTLED: Promise<undefined> = Promise.resolve(undefined);

/** Records that `agy` refused the turn's opening prompt `uuid` at the door, so it takes no steer and awaits no read. */
function markOpenerRefused(steer: TurnSteerState, uuid: string): void {
  steer.isOpenerRefused = true;
  const unreadAt = steer.unreadPrompts.lastIndexOf(uuid);
  if (unreadAt >= 0) {
    steer.unreadPrompts.splice(unreadAt, 1);
  }
}

/** The answer the turn ends with: `answer`, unless the opening prompt `opened` was refused. */
async function answerOfRefusedOpener(answer: AcpAnswer, opened: Promise<AcpAnswer>): Promise<AcpAnswer> {
  // Settled before now, the opening prompt's answer wins the race, as it was listed first.
  const own = await Promise.race([opened, UNSETTLED]);
  if (answer.kind === "result" && own?.kind === "refused") {
    return own;
  }
  return answer;
}

export { answerOfRefusedOpener, markOpenerRefused };
