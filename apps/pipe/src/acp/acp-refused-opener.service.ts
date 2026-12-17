import type { AcpAnswer } from "./acp.types.ts";
import { isPromptNotAdmitted } from "./acp-inbox-cancel.service.ts";

/*
 * A turn whose opening message `agy` turned away at the door, waiting on a question the translator had not read, while
 * a message steered into the turn was taken and answered (#89). Nothing gives the opening message again, so the turn
 * ends as the error its refusal is, never as the steered message's success: the message `agy` let go of unread is
 * reported as one that did not run.
 */

/** Stands for the opening prompt's answer while `agy` has not given it yet. */
const UNSETTLED: Promise<undefined> = Promise.resolve(undefined);

/** The answer the turn ends with: `answer`, unless the opening prompt `opened` was refused at the door. */
async function answerOfRefusedOpener(answer: AcpAnswer, opened: Promise<AcpAnswer>): Promise<AcpAnswer> {
  // Settled before now, the opening prompt's answer wins the race, as it was listed first.
  const own = await Promise.race([opened, UNSETTLED]);
  if (answer.kind === "result" && own !== undefined && isPromptNotAdmitted(own)) {
    return own;
  }
  return answer;
}

export { answerOfRefusedOpener };
