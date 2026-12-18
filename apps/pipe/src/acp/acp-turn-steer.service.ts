import type { AcpAnswer, JsonRecord } from "./acp.types.ts";
import { describeError } from "./acp-error.policy.ts";
import { isPromptNotAdmitted, recordInboxOutcome, watchInboxPrompt } from "./acp-inbox-cancel.service.ts";
import { retireSteer, settleInboxSteer } from "./acp-inbox-steer.service.ts";
import { stringField } from "./acp-json.policy.ts";
import type { LiveSession } from "./acp-open.service.ts";
import { openToolOf } from "./acp-open-tools.policy.ts";
import type { PeerDelivery } from "./acp-peer.types.ts";
import { markPeerRead, takenOf } from "./acp-peer-marks.service.ts";
import { createPromptReads } from "./acp-prompt-reads.policy.ts";
import { type AcpSessionState, releaseReadyHead } from "./acp-session-mcp.service.ts";
import {
  clearBackgroundTies,
  createBackgroundTies,
  observeCallAnnounced,
} from "./acp-turn-background.service.ts";
import { isPromptOfTurn } from "./acp-turn-end.service.ts";
import {
  presentUserEntry,
  sendUserPrompt,
  showSteered,
  takeUnshownSteer,
} from "./acp-turn-prompt.service.ts";
import type { ActivePrompt, QueuedUserAction, TurnSteerState } from "./acp-turn-steer.types.ts";
import { steerableHead } from "./acp-turn-steer-head.service.ts";

/*
 * Steers queued Desktop messages (human, `seatd` inbox, or peer) into a running `agy` turn via a second
 * `session/prompt`, tracking foreground tool calls and unread prompt reads (`acp-turn-end.service.ts`).
 */

const TERMINAL_TOOL_STATUSES: ReadonlySet<string> = new Set(["completed", "failed", "cancelled"]);
/** Guards against concurrent duplicate peer steers for the same queued entry while its delivery persists. */
const inFlightPeerSteers = new WeakSet<QueuedUserAction>();

function createTurnSteerState(): TurnSteerState {
  return {
    openForegroundTools: new Map(),
    background: createBackgroundTies(),
    unshown: [],
    inboxPrompts: new Map(),
    activePrompt: undefined,
    unreadPrompts: [],
    reads: createPromptReads(),
    steerCount: 0,
    replied: undefined,
    isOpenerRefused: false,
    heldPrompt: undefined,
    cancellingPrompt: undefined,
  };
}

function submitSteer(
  state: AcpSessionState,
  live: LiveSession,
  steer: { readonly queued: QueuedUserAction; readonly steered: QueuedUserAction },
): void {
  const queuedAt = state.queuedActions.indexOf(steer.queued);
  if (queuedAt >= 0) {
    state.queuedActions.splice(queuedAt, 1);
  }
  const entry = steer.steered;
  state.steer.steerCount += 1;
  const pending = watchInboxPrompt(state, entry);
  const accepted: QueuedUserAction = {
    ...entry,
    peerDelivery: undefined,
    steerOrder: state.steer.steerCount,
    ...(pending !== undefined && { isProvisional: true }),
  };
  if (pending !== undefined) {
    pending.onTaken = (): void => {
      recordInboxOutcome(live, entry.uuid, "absorbed_mid_turn");
      if (state.live === live) {
        showSteered(state);
      } else {
        takeUnshownSteer(state.steer, accepted);
      }
    };
  }
  const answer = sendUserPrompt(state, live, entry);
  const steered: ActivePrompt = { uuid: entry.uuid, answer, previous: state.steer.activePrompt };
  state.steer.activePrompt = steered;
  state.steer.unreadPrompts = [
    ...state.steer.unreadPrompts.filter((uuid) => uuid !== entry.uuid),
    entry.uuid,
  ];
  state.steer.unshown.push(accepted);
  showSteered(state);
  void answer.then(
    (settled: AcpAnswer): void => {
      if (pending !== undefined) {
        settleInboxSteer(state, { live, prompt: steered, entry: accepted, pending }, settled);
      } else if (settled.kind === "refused" && isPromptOfTurn(state.steer, steered)) {
        retireSteer(state, { prompt: steered, entry: accepted, refusal: settled });
      }
    },
    (error: unknown): void => {
      state.deps.log(`seatd-pipe: steered prompt rejected: ${describeError(error)}`);
    },
  );
}

/** Sends the next steerable message into the running turn, unless a permission or interrupt is open. */
function steerQueuedUser(state: AcpSessionState, options?: { readonly isFreshOnly?: boolean }): void {
  releaseReadyHead(state);
  const isFreshOnly = options?.isFreshOnly === true;
  const entry = steerableHead(state, isFreshOnly);
  const { live } = state;
  if (entry === undefined || live === undefined) {
    return;
  }
  const delivery = entry.peerDelivery;
  if (delivery === undefined) {
    submitSteer(state, live, { queued: entry, steered: entry });
    steerQueuedUser(state, options);
    return;
  }
  const hasForeground = state.steer.openForegroundTools.size > 0;
  let persist: () => Promise<void> = (): Promise<void> => {
    live.drawer.flushOpenMessage("end_turn");
    return presentUserEntry(state, live, entry);
  };
  let steered: QueuedUserAction = { ...entry, isReplayed: true };
  if (hasForeground) {
    persist = (): Promise<void> => takenOf(live, entry);
    steered = { ...entry, isQueued: false, isTaken: true };
  }
  steerPeer(state, live, { entry, delivery, isFreshOnly, isReplayPersist: !hasForeground, persist, steered });
}

function finishPeerSteer(
  state: AcpSessionState,
  peer: { readonly entry: QueuedUserAction; readonly delivery: PeerDelivery; readonly isFreshOnly: boolean },
  options: { readonly isGiven: boolean; readonly hasReplayed: boolean },
): void {
  inFlightPeerSteers.delete(peer.entry);
  if (options.isGiven) {
    steerQueuedUser(state, { isFreshOnly: peer.isFreshOnly });
    return;
  }
  const queuedAt = state.queuedActions.findIndex(
    (action) => action === peer.entry || (action.kind === "user" && action.uuid === peer.entry.uuid),
  );
  if (!peer.delivery.isDropped()) {
    if (options.hasReplayed && queuedAt >= 0) {
      state.queuedActions[queuedAt] = { ...peer.entry, isReplayed: true };
    }
    return;
  }
  if (queuedAt >= 0) {
    state.queuedActions.splice(queuedAt, 1);
  }
  steerQueuedUser(state, { isFreshOnly: peer.isFreshOnly });
}

interface PeerSteerInput {
  readonly entry: QueuedUserAction;
  readonly delivery: PeerDelivery;
  readonly isFreshOnly: boolean;
  readonly isReplayPersist?: boolean;
  persist(): Promise<void>;
  readonly steered: QueuedUserAction;
}

function steerPeer(state: AcpSessionState, live: LiveSession, peer: PeerSteerInput): void {
  if (inFlightPeerSteers.has(peer.entry)) {
    return;
  }
  inFlightPeerSteers.add(peer.entry);
  let hasReplayed = false;
  const persistWithMark = async (): Promise<void> => {
    await peer.persist();
    hasReplayed = peer.isReplayPersist === true;
  };
  void peer.delivery
    .deliver(persistWithMark, (): boolean => {
      if (steerableHead(state, peer.isFreshOnly) !== peer.entry || state.live !== live) {
        return false;
      }
      submitSteer(state, live, { queued: peer.entry, steered: peer.steered });
      return true;
    })
    .then((isGiven: boolean): void => finishPeerSteer(state, peer, { isGiven, hasReplayed }))
    .catch((error: unknown): void => {
      inFlightPeerSteers.delete(peer.entry);
      state.deps.log(`seatd-pipe: peer steer failed: ${describeError(error)}`);
    });
}

/** A step of the running turn ended: a message `agy` refused while a question was open is tried again. */
function steerAtStepEnd(state: AcpSessionState): void {
  if (state.isTurnRunning) {
    steerQueuedUser(state);
  }
}

/**
 * Tracks the running turn's open tool calls, whose results a steered message is shown after. A reply waiting to end
 * the turn is looked at again: once ACP has caught up with the transcript it ends at once (`acp-turn-end.service.ts`).
 */
function observeTurnUpdate(state: AcpSessionState, update: JsonRecord): void {
  const kind = stringField(update, "sessionUpdate") ?? "";
  const toolCallId = stringField(update, "toolCallId");
  if (kind === "tool_call" && toolCallId !== undefined) {
    state.steer.openForegroundTools.set(toolCallId, openToolOf(update));
    observeCallAnnounced(state, toolCallId);
  } else if (
    kind === "tool_call_update" &&
    toolCallId !== undefined &&
    TERMINAL_TOOL_STATUSES.has(stringField(update, "status") ?? "")
  ) {
    state.steer.openForegroundTools.delete(toolCallId);
  }
  showSteered(state);
  state.wakeup?.onTurnReadyToEnd();
}

function observeInputRead(state: AcpSessionState, named: string | undefined): void {
  if (!state.isTurnRunning) {
    return;
  }
  const { unreadPrompts } = state.steer;
  let read = named;
  if (named === undefined) {
    read = unreadPrompts.shift();
  } else if (unreadPrompts.includes(named)) {
    unreadPrompts.splice(unreadPrompts.indexOf(named), 1);
  }
  if (read !== undefined) {
    markPeerRead(state, read);
  }
  if (unreadPrompts.length === 0) {
    state.wakeup?.onTurnReadyToEnd();
  }
}

function beginSteerableTurn(state: AcpSessionState, answer: Promise<AcpAnswer>, uuid: string): void {
  endSteerableTurn(state);
  const opener: ActivePrompt = { uuid, answer, previous: undefined };
  state.steer.activePrompt = opener;
  void answer.then(
    (settled: AcpAnswer): void => {
      if (isPromptNotAdmitted(settled) && isPromptOfTurn(state.steer, opener)) {
        state.steer.isOpenerRefused = true;
      }
    },
    (error: unknown): void => {
      state.deps.log(`seatd-pipe: the turn's opening prompt rejected: ${describeError(error)}`);
    },
  );
  state.steer.unreadPrompts = [uuid];
  clearBackgroundTies(state.steer.background);
  state.steer.replied = Promise.withResolvers<void>();
}

function endSteerableTurn(state: AcpSessionState): void {
  state.steer.openForegroundTools.clear();
  clearBackgroundTies(state.steer.background);
  showSteered(state);
  state.steer.activePrompt = undefined;
  state.steer.unreadPrompts = [];
  state.steer.replied = undefined;
  state.steer.isOpenerRefused = false;
}

export {
  beginSteerableTurn,
  createTurnSteerState,
  endSteerableTurn,
  observeInputRead,
  observeTurnUpdate,
  steerAtStepEnd,
  steerQueuedUser,
};
