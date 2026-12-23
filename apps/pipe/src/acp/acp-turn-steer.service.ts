import type { AcpAnswer, JsonRecord } from "./acp.types.ts";
import { describeError } from "./acp-error.policy.ts";
import { isPromptNotAdmitted, recordInboxOutcome, watchInboxPrompt } from "./acp-inbox-cancel.service.ts";
import { retireSteer, settleInboxSteer } from "./acp-inbox-steer.service.ts";
import { stringField } from "./acp-json.policy.ts";
import type { LiveSession } from "./acp-open.service.ts";
import { openToolOf } from "./acp-open-tools.policy.ts";
import type { PeerDelivery } from "./acp-peer.types.ts";
import { takenOf } from "./acp-peer-marks.service.ts";
import { createPromptReads } from "./acp-prompt-reads.policy.ts";
import { readUnnamedPrompt, takeUnreadAtTurnStart } from "./acp-read-table.service.ts";
import { markOpenerRefused } from "./acp-refused-opener.service.ts";
import { releaseReadyHead, takeFromQueue, withdrawFromQueue } from "./acp-scheduler.service.ts";
import type { AcpSessionState } from "./acp-session-mcp.service.ts";
import {
  isReadWatchable,
  noteJoinedRead,
  noteSteerRead,
  showUnlessReadWatched,
  watchFinish,
} from "./acp-steer-read.service.ts";
import {
  clearBackgroundTies,
  createBackgroundTies,
  observeCallAnnounced,
} from "./acp-turn-background.service.ts";
import { isPromptOfTurn } from "./acp-turn-end.service.ts";
import { sendUserPrompt, showSteered, takeUnshownSteer } from "./acp-turn-prompt.service.ts";
import type { ActivePrompt, QueuedUserAction, TurnSteerState } from "./acp-turn-steer.types.ts";
import { steerableHead } from "./acp-turn-steer-head.service.ts";

/*
 * Steers queued Desktop messages (human, `seatd` inbox, or peer) into a running `agy` turn via a second
 * `session/prompt`, tracking foreground tool calls and unread prompt reads (`acp-turn-end.service.ts`). A message
 * steered in is shown to Desktop when `agy` reads it (`acp-steer-read.service.ts`).
 */

const TERMINAL_TOOL_STATUSES: ReadonlySet<string> = new Set(["completed", "failed", "cancelled"]);
/** Guards against concurrent duplicate peer steers for the same queued entry while its delivery persists. */
const inFlightPeerSteers = new WeakSet<QueuedUserAction>();

function createTurnSteerState(): TurnSteerState {
  return {
    openForegroundTools: new Map(),
    background: createBackgroundTies(),
    unshown: [],
    readSteers: new Set(),
    nativeFinish: undefined,
    isPlannerCancelled: false,
    readAtFinish: new Set(),
    turnedAway: new Set(),
    turnedAwayGive: new Set(),
    inboxPrompts: new Map(),
    inboxAtEnd: new Set(),
    activePrompt: undefined,
    unreadPrompts: [],
    parked: [],
    reads: createPromptReads(),
    readsOf: undefined,
    isAgyWatched: false,
    lostCopies: [],
    steerCount: 0,
    ownReads: 0,
    ownBodies: [],
    givenBack: new Map(),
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
  takeFromQueue(state, steer.queued);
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
  const previous = state.steer.activePrompt;
  const steered: ActivePrompt = { uuid: entry.uuid, answer, isAnswered: false, previous };
  state.steer.activePrompt = steered;
  watchFinish(state, steered);
  state.steer.unreadPrompts = [
    ...state.steer.unreadPrompts.filter((uuid) => uuid !== entry.uuid),
    entry.uuid,
  ];
  // Shown once `agy` reads it (`acp-steer-read.service.ts`), which is not before the step it is in ends. One steered
  // for the first time to an `agy` that has shown no read of its own yet is shown as it is given; one given again is
  // held for its read, unless no read can be seen at all.
  let isWatched = state.steer.isAgyWatched;
  if (entry.steerOrder !== undefined || entry.isHeldByAgy === true) {
    isWatched = isReadWatchable(state);
  }
  state.steer.unshown.push(accepted);
  showUnlessReadWatched(state, [accepted], isWatched);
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
  // Its records are written before `agy` is given it; its own line, as anyone's, once `agy` reads it.
  steerPeer(state, live, {
    entry,
    delivery,
    isFreshOnly,
    persist: (): Promise<void> => takenOf(live, entry),
    steered: { ...entry, isQueued: false, isTaken: true },
  });
}

function finishPeerSteer(
  state: AcpSessionState,
  peer: { readonly entry: QueuedUserAction; readonly delivery: PeerDelivery; readonly isFreshOnly: boolean },
  isGiven: boolean,
): void {
  inFlightPeerSteers.delete(peer.entry);
  if (isGiven) {
    steerQueuedUser(state, { isFreshOnly: peer.isFreshOnly });
    return;
  }
  const queued = state.queuedActions.find(
    (action) => action === peer.entry || (action.kind === "user" && action.uuid === peer.entry.uuid),
  );
  if (!peer.delivery.isDropped()) {
    return;
  }
  if (queued !== undefined) {
    withdrawFromQueue(state, queued);
  }
  steerQueuedUser(state, { isFreshOnly: peer.isFreshOnly });
}

interface PeerSteerInput {
  readonly entry: QueuedUserAction;
  readonly delivery: PeerDelivery;
  readonly isFreshOnly: boolean;
  persist(): Promise<void>;
  readonly steered: QueuedUserAction;
}

function steerPeer(state: AcpSessionState, live: LiveSession, peer: PeerSteerInput): void {
  if (inFlightPeerSteers.has(peer.entry)) {
    return;
  }
  inFlightPeerSteers.add(peer.entry);
  void peer.delivery
    .deliver(peer.persist, (): boolean => {
      if (steerableHead(state, peer.isFreshOnly) !== peer.entry || state.live !== live) {
        return false;
      }
      submitSteer(state, live, { queued: peer.entry, steered: peer.steered });
      return true;
    })
    .then((isGiven: boolean): void => finishPeerSteer(state, peer, isGiven))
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
    // A launch approved for this call that never reached the bridge is not left for a later call to use.
    state.approvedSessionPlaces.retireCall(toolCallId);
  }
  showSteered(state);
  state.wakeup?.onTurnReadyToEnd();
}

/**
 * `agy` read a prompt: the one `named` by its whole text; for any other read, the one `withUnnamedRead` takes it for,
 * which for a read `agy` cut short may be one the turn does not wait on, and for a copy a lost `agy` kept is only of
 * the messages this `agy` was given again.
 */
function observeInputRead(
  state: AcpSessionState,
  named: string | undefined,
  options?: { readonly cut?: string | undefined; readonly body?: string | undefined },
): void {
  if (!state.isTurnRunning) {
    return;
  }
  const { steer } = state;
  const { unreadPrompts } = steer;
  let read = named;
  let joined: readonly string[] = [];
  let isByOrder = false;
  if (named === undefined) {
    ({ read, joined, isByOrder } = readUnnamedPrompt(state, options));
  }
  if (read !== undefined && unreadPrompts.includes(read)) {
    unreadPrompts.splice(unreadPrompts.indexOf(read), 1);
  }
  noteSteerRead(state, read, { isByOrder });
  noteJoinedRead(state, joined, { isByOrder });
  if (unreadPrompts.length === 0) {
    state.wakeup?.onTurnReadyToEnd();
  }
}

function beginSteerableTurn(state: AcpSessionState, answer: Promise<AcpAnswer>, uuid: string): void {
  endSteerableTurn(state);
  const opener: ActivePrompt = { uuid, answer, isAnswered: false, previous: undefined };
  state.steer.activePrompt = opener;
  state.steer.inboxAtEnd.clear();
  state.steer.nativeFinish = undefined;
  state.steer.isPlannerCancelled = false;
  state.steer.readAtFinish = new Set();
  watchFinish(state, opener);
  void answer.then(
    (settled: AcpAnswer): void => {
      if (isPromptNotAdmitted(settled) && isPromptOfTurn(state.steer, opener)) {
        markOpenerRefused(state.steer, opener.uuid);
      }
    },
    (error: unknown): void => {
      state.deps.log(`seatd-pipe: the turn's opening prompt rejected: ${describeError(error)}`);
    },
  );
  state.steer.unreadPrompts = takeUnreadAtTurnStart(state.steer, uuid);
  clearBackgroundTies(state.steer.background);
  state.steer.replied = Promise.withResolvers<void>();
}

function endSteerableTurn(state: AcpSessionState): void {
  state.steer.openForegroundTools.clear();
  clearBackgroundTies(state.steer.background);
  showSteered(state);
  if (state.steer.activePrompt !== undefined) {
    state.steer.parked = state.steer.unreadPrompts;
  }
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
