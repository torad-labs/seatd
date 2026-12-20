import type { JsonRecord } from "./acp.types.ts";
import type { LiveSession } from "./acp-open.service.ts";
import {
  bodyOfPrompt,
  bodyOfRead,
  createPromptReads,
  cutBodyOfRead,
  isAwaitingRead,
  matchesCutBody,
  matchesReadBody,
  type SentPrompt,
} from "./acp-prompt-reads.policy.ts";
import type { AcpSessionState } from "./acp-session-mcp.service.ts";
import type { TurnSteerState } from "./acp-turn-steer.types.ts";

/*
 * Whose prompts the read table (`acp-prompt-reads.policy.ts`) holds: one `agy`'s, the one being given a prompt. A new
 * `agy` starts it empty, before its first prompt, so nothing an `agy` before it was given can be matched to its reads,
 * nor make a later message with the same words ambiguous. A message the lost one had not read is given to the new one
 * again in a prompt of its own (`settleSteersAtTurnEnd`, `joinUnreadSteers`), and that prompt is what the table holds
 * for it. Whether an `agy` resuming the conversation also reads the copies the lost one kept is not known: they are
 * kept apart (`lostCopies`), with those of every `agy` lost before it on the conversation that it never read, so a read
 * of one counts only for a message this `agy` was given again, read with it (`withUnnamedRead`).
 *
 * The texts of every prompt given to this `agy` are kept apart from the table, read or not (`ownBodies`): a transcript
 * read of one, whenever it comes, shows this `agy`'s reads can be seen, where a step new by its index alone may be one
 * the `agy` before it wrote late.
 */

/** Far more prompts than one `agy` is given before a read of one shows; the oldest are let go. */
const MAX_OWN_BODIES = 64;

/** Makes the read table `live`'s `agy`'s before it is given a prompt. */
function startReadsOf(state: AcpSessionState, live: LiveSession): void {
  const { steer } = state;
  const owner = steer.readsOf;
  if (owner?.connection === live.connection) {
    return;
  }
  const isSameConversation = owner?.conversation === live.acpSessionId;
  let lost: SentPrompt[] = [];
  if (isSameConversation) {
    lost = [...steer.lostCopies, ...steer.reads.sent];
  }
  steer.lostCopies = lost;
  steer.reads = createPromptReads();
  steer.parked = [];
  steer.ownBodies = [];
  steer.readsOf = { connection: live.connection, conversation: live.acpSessionId };
}

/** `agy` is being given `prompt`: its text is one of this `agy`'s own. */
function noteOwnPrompt(steer: TurnSteerState, prompt: readonly JsonRecord[]): void {
  steer.ownBodies = [...steer.ownBodies, bodyOfPrompt(prompt)].slice(-MAX_OWN_BODIES);
}

/** Whether a transcript step is a read, whole or cut short, of a prompt given to this `agy` (`noteOwnPrompt`). */
function isOwnReadStep(
  steer: TurnSteerState,
  step: { readonly content?: string | undefined; readonly isTruncated?: boolean | undefined },
): boolean {
  const body = bodyOfRead(step);
  const cut = cutBodyOfRead(step);
  return steer.ownBodies.some(
    (own) =>
      (body !== undefined && matchesReadBody(own, body)) || (cut !== undefined && matchesCutBody(own, cut)),
  );
}

/**
 * The prompts the turn opening with `uuid` waits on `agy` to read. What this `agy` holds unread from the turn before,
 * kept at a Stop or past a failure (`settleSteersAtTurnEnd`), it reads first, and the turn waits on it too. A new `agy`
 * holds nothing it was not given (`startReadsOf`).
 */
function takeUnreadAtTurnStart(steer: TurnSteerState, uuid: string): string[] {
  const isHeld = (held: string): boolean => isAwaitingRead(steer.reads, held);
  const parked = steer.parked.filter(isHeld);
  const carried = steer.unshown
    .map((entry) => entry.uuid)
    .filter((held) => held !== uuid && isHeld(held) && !parked.includes(held));
  steer.parked = [];
  return [...parked, ...carried, uuid];
}

export { isOwnReadStep, noteOwnPrompt, startReadsOf, takeUnreadAtTurnStart };
