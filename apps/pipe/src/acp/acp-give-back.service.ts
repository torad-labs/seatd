import type { AcpAnswer } from "./acp.types.ts";
import type { LiveSession } from "./acp-open.service.ts";
import type { AcpSessionState } from "./acp-session-mcp.service.ts";
import type { QueuedUserAction } from "./acp-turn-steer.types.ts";

/*
 * The bound on giving a message `agy` let go of unread again (`givenBack`): no third give to one `agy` with no read of
 * its own seen since the first. A give is counted against the `agy` that held the message; the bound asks whether the
 * `agy` it would go to now is that one. An `agy` started in place of one that exited holding it has not been given it,
 * and is, as the opening message of a turn `agy` was lost in is.
 */

/** The turn at whose end a message may be given again: the `agy` it ran on and how it ended. */
interface GiveBackTurn {
  readonly live: LiveSession;
  readonly answer: AcpAnswer;
}

/**
 * The `agy` that held the turn's prompts, which a message given back is counted against: the read table's owner
 * (`startReadsOf`). An `agy` started in place of a lost one before the turn's end has been given nothing yet, so it is
 * not the live connection that let go of them.
 */
function holderOf(state: AcpSessionState, live: LiveSession): LiveSession["connection"] {
  return state.steer.readsOf?.connection ?? live.connection;
}

/**
 * The `agy` a message given again at the end of the turn `live` ran would go to: the live one. When the turn ended with
 * `live`'s `agy` gone, that is one started in its place, or none yet, never the one gone, though `live` still names it
 * until it is let go of (`detachDeadAcpSession`); a Stop's turn that ended so is answered as cancelled once it is.
 */
function recipientOf(state: AcpSessionState, turn: GiveBackTurn): LiveSession["connection"] | undefined {
  const current = state.live?.connection;
  if (turn.answer.kind === "ended" && current === turn.live.connection) {
    return undefined;
  }
  return current;
}

/**
 * Whether message `entry` was given back already to the `agy` it would go to now (`recipientOf`), with no read of that
 * `agy`'s own seen since: with no new evidence, another Stop is no more reason to give it than the first was, and it
 * would run once more each time.
 */
function isGivenBackHere(state: AcpSessionState, turn: GiveBackTurn, entry: QueuedUserAction): boolean {
  const { steer } = state;
  const back = steer.givenBack.get(entry.uuid);
  return back !== undefined && back.connection === recipientOf(state, turn) && back.reads === steer.ownReads;
}

export { holderOf, isGivenBackHere };
