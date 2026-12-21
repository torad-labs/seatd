import type { JsonRecord } from "./acp.types.ts";
import type { LiveSession } from "./acp-open.service.ts";
import {
  bodyOfPrompt,
  bodyOfRead,
  cutBodyOfRead,
  matchesCutBody,
  matchesReadBody,
  type OwnPrompt,
  type SentPrompt,
} from "./acp-prompt-read-match.policy.ts";
import { createPromptReads, isAwaitingRead, withUnnamedRead } from "./acp-prompt-reads.policy.ts";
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
    // A prompt refused at the door was never held. It cannot compete with a later transcript step.
    // Only its last send was refused; an earlier accepted copy of the same message may still be waiting.
    const held = steer.reads.sent.filter(
      (sent, at, all) =>
        !steer.turnedAway.has(sent.uuid) || at !== all.findLastIndex((other) => other.uuid === sent.uuid),
    );
    lost = [...steer.lostCopies, ...held];
  }
  steer.lostCopies = lost;
  steer.reads = createPromptReads();
  steer.parked = [];
  steer.ownBodies = [];
  steer.readsOf = { connection: live.connection, conversation: live.acpSessionId };
}

/** `agy` is being given `prompt`: its text is one of this `agy`'s own. */
function noteOwnPrompt(
  steer: TurnSteerState,
  prompt: readonly JsonRecord[],
  options?: { readonly isPlanMode?: boolean | undefined },
): void {
  const own: OwnPrompt = {
    body: bodyOfPrompt(prompt),
    ...(options?.isPlanMode === true && { isPlanMode: true }),
  };
  steer.ownBodies = [...steer.ownBodies, own].slice(-MAX_OWN_BODIES);
}

function isCompetingLostStep(
  steer: TurnSteerState,
  read: { readonly body: string | undefined; readonly cut: string | undefined },
  isPlanMode: boolean,
): boolean {
  return steer.lostCopies.some((copy) => {
    const copyPlan = isPlanMode || copy.isPlanMode === true;
    if (read.body !== undefined) {
      if (!matchesReadBody(copy.body, read.body, copyPlan)) {
        return false;
      }
      return !(copy.body === read.body && steer.ownBodies.some((own) => own.body === read.body));
    }
    if (read.cut === undefined || !matchesCutBody(copy.body, read.cut, copyPlan)) {
      return false;
    }
    return !steer.ownBodies.some((own) => own.body === copy.body);
  });
}

/** Whether a transcript step is a read, whole or cut short, of a prompt given to this `agy` (`noteOwnPrompt`). */
function isOwnReadStep(
  steer: TurnSteerState,
  step: { readonly content?: string | undefined; readonly isTruncated?: boolean | undefined },
  isPlanMode = false,
): boolean {
  const body = bodyOfRead(step);
  const cut = cutBodyOfRead(step);
  if (isCompetingLostStep(steer, { body, cut }, isPlanMode)) {
    return false;
  }
  return steer.ownBodies.some((own) => {
    const isPlan = isPlanMode || own.isPlanMode === true;
    return (
      (body !== undefined && matchesReadBody(own.body, body, isPlan)) ||
      (cut !== undefined && matchesCutBody(own.body, cut, isPlan))
    );
  });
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

/** Applies a transcript read whose whole text did not match one prompt directly (`withUnnamedRead`). */
function readUnnamedPrompt(
  state: AcpSessionState,
  options?: { readonly cut?: string | undefined; readonly body?: string | undefined },
): { readonly read: string | undefined; readonly joined: readonly string[]; readonly isByOrder: boolean } {
  const { steer } = state;
  const counted = withUnnamedRead(steer.reads, steer.lostCopies, {
    cut: options?.cut,
    body: options?.body,
    oldest: steer.unreadPrompts[0],
    own: steer.ownBodies,
    isPlanMode: state.permissionMode === "plan",
  });
  steer.reads = counted.reads;
  steer.lostCopies = [...counted.lost];
  return { read: counted.read, joined: counted.joined, isByOrder: counted.isByOrder };
}

export { isOwnReadStep, noteOwnPrompt, readUnnamedPrompt, startReadsOf, takeUnreadAtTurnStart };
