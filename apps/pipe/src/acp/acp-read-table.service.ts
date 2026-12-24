import type { JsonRecord } from "./acp.types.ts";
import type { LiveSession } from "./acp-open.service.ts";
import {
  bodyOfPrompt,
  bodyOfRead,
  cutBodyOfRead,
  matchesCutBody,
  matchesReadBody,
  type OwnPrompt,
} from "./acp-prompt-read-match.policy.ts";
import { createPromptReads, isAwaitingRead, withUnnamedRead } from "./acp-prompt-reads.policy.ts";
import type { AcpSessionState } from "./acp-session-mcp.service.ts";
import type { TurnSteerState } from "./acp-turn-steer.types.ts";

/*
 * Whose prompts the read table (`acp-prompt-reads.policy.ts`) holds: one `agy`'s, the one being given a prompt. A new
 * `agy` starts it empty, before its first prompt, so nothing an `agy` before it was given can be matched to its reads,
 * nor make a later message with the same words ambiguous. A message the lost one had not read is given to the new one
 * again in a prompt of its own (`settleSteersAtTurnEnd`, `joinUnreadSteers`), and that prompt is what the table holds
 * for it.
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
  if (steer.readsOf?.connection === live.connection) {
    return;
  }
  steer.reads = createPromptReads();
  steer.ownBodies = [];
  steer.readsOf = { connection: live.connection, conversation: live.agySessionId };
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

/** Whether a transcript step is a read, whole or cut short, of a prompt given to this `agy` (`noteOwnPrompt`). */
function isOwnReadStep(
  steer: TurnSteerState,
  step: { readonly content?: string | undefined; readonly isTruncated?: boolean | undefined },
  isPlanMode = false,
): boolean {
  const body = bodyOfRead(step);
  const cut = cutBodyOfRead(step);
  return steer.ownBodies.some((own) => {
    const isPlan = isPlanMode || own.isPlanMode === true;
    return (
      (body !== undefined && matchesReadBody(own.body, body, isPlan)) ||
      (cut !== undefined && matchesCutBody(own.body, cut, isPlan))
    );
  });
}

/** The prompts the turn opening with `uuid` waits on `agy` to read: its own message and those given with it. */
function takeUnreadAtTurnStart(steer: TurnSteerState, uuid: string): string[] {
  const carried = steer.unshown
    .map((entry) => entry.uuid)
    .filter((held) => held !== uuid && isAwaitingRead(steer.reads, held));
  return [...carried, uuid];
}

/** Applies a transcript read whose whole text did not match one prompt directly (`withUnnamedRead`). */
function readUnnamedPrompt(
  state: AcpSessionState,
  options?: { readonly cut?: string | undefined; readonly body?: string | undefined },
): { readonly read: string | undefined; readonly joined: readonly string[]; readonly isByOrder: boolean } {
  const { steer } = state;
  const counted = withUnnamedRead(steer.reads, {
    cut: options?.cut,
    oldest: steer.unreadPrompts[0],
    own: steer.ownBodies,
    isPlanMode: state.permissionMode === "plan",
  });
  steer.reads = counted.reads;
  return { read: counted.read, joined: counted.joined, isByOrder: counted.isByOrder };
}

export { isOwnReadStep, noteOwnPrompt, readUnnamedPrompt, startReadsOf, takeUnreadAtTurnStart };
