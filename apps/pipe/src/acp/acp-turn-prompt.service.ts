import type { AcpAnswer, JsonRecord } from "./acp.types.ts";
import { describeError } from "./acp-error.policy.ts";
import { userReplayFrame } from "./acp-frames.policy.ts";
import { takeHookContextBlocks } from "./acp-hook-admission.policy.ts";
import { isInboxEntry, notePromptSent } from "./acp-inbox-cancel.service.ts";
import { recordField } from "./acp-json.policy.ts";
import type { LiveSession } from "./acp-open.service.ts";
import { bridgeGuidanceBlockOf, promptBlocksOf } from "./acp-prompt-blocks.policy.ts";
import { withPromptCopy } from "./acp-prompt-reads.policy.ts";
import { noteOwnPrompt, startReadsOf } from "./acp-read-table.service.ts";
import { noteFirstPrompt } from "./acp-session-context.service.ts";
import type { AcpSessionState } from "./acp-session-mcp.service.ts";
import { expandedContentOf, hasExpandableSkillInvocation } from "./acp-skill-invocation.policy.ts";
import { timerOf, waitOnTimer } from "./acp-timer.service.ts";
import { messageTextOf, recordedOriginOf } from "./acp-transcript.policy.ts";
import type { QueueOperationRecord } from "./acp-turn-drawer.types.ts";
import type { QueuedUserAction, TurnSteerState } from "./acp-turn-steer.types.ts";
import { isTypedTurn } from "./acp-typed-turn.policy.ts";

/*
 * Turns one queued Desktop user message into what `agy` and Desktop see: the queue `dequeue` record, the user
 * replay frame and transcript line (once per message, even when a refused steer re-queues it; for a message steered
 * into a running turn, once `agy` has read it, `acp-steer-read.service.ts`), and the
 * `session/prompt` blocks with the bridge's one-shot guidance and cross-model handoff context prepended, and a
 * typed Claude skill given as its body (`acp-skill-invocation.policy.ts`): what was typed expands, decided on
 * Desktop's content as sent and only when the user typed it (`acp-typed-turn.policy.ts`), before the content is
 * rewritten into prompt blocks.
 */

const DEFAULT_ROSTER_SETTLE_MS = 80;
/**
 * What stands between two messages given in one prompt: a block of its own, no words, which `agy`'s read holds as it
 * holds every text block, so the read still matches the prompt (`acp-prompt-reads.policy.ts`).
 */
const JOIN_BLOCK: JsonRecord = { type: "text", text: "\n\n" };
/** Tracks user entries already persisted/replayed so concurrent steer/turn handoff never replays twice. */
const replayedUserEntries = new WeakSet<QueuedUserAction>();

/**
 * Waits a brief bounded grace for `available_commands_update` before expanding turn 1's typed local skill, waking
 * early if the roster arrives. On a resumed session (`!isFreshAgySession`), settling after the grace lets local
 * Claude skills expand reliably on turn 1 even when `agy` omits a resume roster announcement.
 */
async function waitForRosterSettle(
  state: AcpSessionState,
  live: LiveSession,
  entry: QueuedUserAction,
): Promise<void> {
  if (state.isRosterSettled || state.isClosed || !isTypedTurn(entry)) {
    return;
  }
  const message = recordField(entry.line, "message") ?? { role: "user", content: "" };
  if (!hasExpandableSkillInvocation(message.content, state.discovered?.commands ?? [])) {
    return;
  }
  const graceMs = state.deps.rosterSettleMs ?? DEFAULT_ROSTER_SETTLE_MS;
  if (graceMs > 0) {
    const wait = waitOnTimer(timerOf(state.deps), graceMs);
    await Promise.race([state.rosterSettled.promise, wait.done]);
    wait.cancel();
  }
  if (!(state.isRosterSettled || state.isClosed || live.isFreshAgySession || state.live !== live)) {
    state.isRosterSettled = true;
    state.rosterSettled.resolve();
  }
}

/** The blocks of a message's own content, with nothing of the bridge's: a typed Claude skill is given as its body. */
function messageBlocksOf(state: AcpSessionState, live: LiveSession, entry: QueuedUserAction): JsonRecord[] {
  const message = recordField(entry.line, "message") ?? { role: "user", content: "" };
  let { content } = message;
  // Until `agy` announces its roster or answers a prompt it may still own the typed name, so nothing expands yet.
  if (isTypedTurn(entry) && state.isRosterSettled) {
    content = expandedContentOf(content, {
      commands: state.discovered?.commands ?? [],
      nativeNames: new Set(state.commands.map((command) => command.name)),
    });
  }
  return promptBlocksOf(content, { canTakeImages: live.canTakeImages });
}

/** Builds the prompt blocks, consuming any pending guidance, handoff and skill refresh so each is sent once. */
function promptForUserMessage(
  state: AcpSessionState,
  live: LiveSession,
  entry: QueuedUserAction,
): JsonRecord[] {
  const blocks = messageBlocksOf(state, live, entry);
  const guidance = state.pendingBridgeGuidance;
  state.pendingBridgeGuidance = undefined;
  const handoff = state.pendingHandoff;
  state.pendingHandoff = undefined;
  const skillsRefresh = state.pendingSkillsRefresh;
  state.pendingSkillsRefresh = undefined;
  const prefix: JsonRecord[] = [];
  if (guidance !== undefined && !live.hasNativeSystemPromptAppend) {
    prefix.push(bridgeGuidanceBlockOf(guidance));
  }
  if (handoff !== undefined) {
    if (!live.isFreshAgySession && handoff.peerUuids.length > 0) {
      state.deps.log(
        `seatd-pipe: replaying ${handoff.peerUuids.length} peer message(s); no read recorded for this agy conversation`,
      );
    }
    prefix.push({ type: "text", text: handoff.text });
  }
  if (skillsRefresh !== undefined) {
    prefix.push({ type: "text", text: skillsRefresh });
  }
  prefix.push(...takeHookContextBlocks(state.hookState, entry.line));
  const prompt = [...prefix, ...blocks];
  noteFirstPrompt(state, live, prompt);
  return prompt;
}

/** Whether Desktop was shown `entry` and the transcript holds it, which happens once however often it is queued. */
function wasPresented(entry: QueuedUserAction): boolean {
  return entry.isReplayed === true || replayedUserEntries.has(entry);
}

/** Shows Desktop the message it is about to run and returns its `message` record. */
async function presentUserEntry(
  state: AcpSessionState,
  live: LiveSession,
  entry: QueuedUserAction,
): Promise<void> {
  const message = recordField(entry.line, "message") ?? { role: "user", content: "" };
  if (wasPresented(entry)) {
    return;
  }
  if (entry.isQueued && !isInboxEntry(entry)) {
    live.drawer.recordQueueOperation({
      operation: "dequeue",
      commandUuid: entry.uuid,
      content: undefined,
      reason: undefined,
    });
  }
  state.deps.writeLine(userReplayFrame(live.sessionId, entry.line, { uuid: entry.uuid }));
  let origin = recordedOriginOf(entry.line);
  if (isInboxEntry(entry)) {
    // A new conversation needs the history; the native conversation that took it already has these words.
    origin = { ...origin, seatdInbox: true, agySessionId: live.acpSessionId };
    if (entry.isProvisional === true) {
      origin = { ...origin, inboxIntake: "pending" };
    }
  }
  let isMeta: boolean | undefined;
  if (entry.line.isMeta === true) {
    isMeta = true;
  }
  await live.drawer.persistUser(entry.uuid, message, { origin, isMeta });
  replayedUserEntries.add(entry);
}

/**
 * Ends the wait for `agy`'s roster at its first answer to a prompt. `agy` announces a roster after `session/new`,
 * and whether it does after `session/resume` is not known; it writes a prompt's updates before the prompt's answer,
 * so a roster not heard by then is none, and a resumed session expands local skills from its second message on. A
 * roster heard later still takes its names for `agy`. An `agy` that ended answered nothing.
 */
function settleRosterAt(state: AcpSessionState, answer: AcpAnswer): void {
  if (answer.kind !== "ended") {
    state.isRosterSettled = true;
    state.rosterSettled.resolve();
  }
}

/**
 * Gives `agy` `entry`'s prompt, the blocks of each message `joined` to it after, in order (`takeHeldBehind`), each
 * after a blank line of its own (`JOIN_BLOCK`), so one message's last words do not run into the next one's first.
 */
function sendUserPrompt(
  state: AcpSessionState,
  live: LiveSession,
  entry: QueuedUserAction,
  joined: readonly QueuedUserAction[] = [],
): Promise<AcpAnswer> {
  const prompt = [
    ...promptForUserMessage(state, live, entry),
    ...joined.flatMap((held) => [JOIN_BLOCK, ...messageBlocksOf(state, live, held)]),
  ];
  if (state.dispatching?.entry === entry) {
    state.dispatching.phase = "given";
  }
  // Before it goes: `agy` may write that it read the prompt at any moment after. A message given again whose earlier
  // copy the same `agy` has not read is read twice: `agy` keeps a prompt it took until it reads it, through a Stop
  // (agy 1.5.32). Only one it refused, saying it never took it, is not in its queue. A new `agy` holds none of them.
  const others = joined.map((held) => held.uuid);
  const isPlanMode = state.permissionMode === "plan";
  startReadsOf(state, live);
  noteOwnPrompt(state.steer, prompt, { isPlanMode });
  for (const uuid of [entry.uuid, ...others]) {
    state.steer.turnedAwayGive.delete(uuid);
  }
  if (state.steer.turnedAway.delete(entry.uuid)) {
    notePromptSent(state, entry.uuid, prompt, others);
  } else {
    state.steer.reads = withPromptCopy(state.steer.reads, entry.uuid, prompt, {
      joined: others,
      isPlanMode,
    });
  }
  state.interaction.dispatch(live.connection, [entry.uuid, ...others]);
  const answered = live.connection.request("session/prompt", { sessionId: live.acpSessionId, prompt });
  void answered.then(
    (answer: AcpAnswer): void => settleRosterAt(state, answer),
    (error: unknown): void => {
      state.deps.log(`seatd-pipe: prompt roster settle failed: ${describeError(error)}`);
    },
  );
  return answered;
}

/** A peer is given its prompt only after its user line is written; the returned answer may still be pending. */
async function submitPeerPrompt(
  state: AcpSessionState,
  live: LiveSession,
  entry: QueuedUserAction,
  delivery: NonNullable<QueuedUserAction["peerDelivery"]>,
): Promise<{ readonly answer: Promise<AcpAnswer> } | undefined> {
  let submitted: { readonly answer: Promise<AcpAnswer> } | undefined;
  await delivery.deliver(
    (): Promise<void> => presentUserEntry(state, live, entry),
    (): boolean => {
      state.wakeup?.beforeUserTurn();
      submitted = { answer: sendUserPrompt(state, live, entry) };
      return true;
    },
  );
  return submitted;
}

function takeUnshownSteer(steer: TurnSteerState, entry: QueuedUserAction): boolean {
  const index = steer.unshown.indexOf(entry);
  if (index < 0) {
    return false;
  }
  steer.unshown.splice(index, 1);
  // Before reads are visible, a steer may be ready to show but still waiting behind a tool.
  // That mark belongs to this send, not to a retry with the same UUID once reads are visible.
  steer.readSteers.delete(entry.uuid);
  return true;
}

/** True once `entry` may be shown: `agy` read it, or Desktop was already shown it. */
function isReadSteer(steer: TurnSteerState, entry: QueuedUserAction): boolean {
  return steer.readSteers.has(entry.uuid) || wasPresented(entry);
}

/**
 * Shows Desktop each message given to `agy` that `agy` has read, in the order given: its `dequeue` record and its echo,
 * after the text `agy` said before it. None is shown ahead of an earlier one `agy` has not read, nor while what comes
 * first is still to be drawn: a foreground tool's result, or a dropped call's notice while that is kept back.
 */
function showSteered(state: AcpSessionState, live: LiveSession | undefined = state.live): void {
  const { steer } = state;
  const isDropKept = state.promptStop?.drop?.isShown === false;
  if (live === undefined || steer.openForegroundTools.size > 0 || isDropKept) {
    return;
  }
  let [next] = steer.unshown;
  while (next !== undefined && isReadSteer(steer, next)) {
    steer.unshown.shift();
    steer.readSteers.delete(next.uuid);
    // Mid-turn steer boundary: `pause_turn` commits preceding text without telling Desktop's renderer the turn ended.
    live.drawer.flushOpenMessage("pause_turn");
    presentUserEntry(state, live, next).catch((error: unknown): void =>
      state.deps.log(`seatd-pipe: could not write a steered user message's line: ${describeError(error)}`),
    );
    [next] = steer.unshown;
  }
}

/**
 * Records a message queued during a turn, as Claude Code does. A peer's record is the one a steer during a foreground
 * tool waits for, so it is written as a required line and its promise kept; a typed one's is not waited for.
 */
function recordEnqueued(
  live: LiveSession,
  queued: {
    readonly parsed: JsonRecord;
    readonly uuid: string;
    readonly isPeer: boolean;
    readonly log?: ((line: string) => void) | undefined;
  },
): Promise<void> | undefined {
  let origin = recordField(queued.parsed, "origin");
  if (queued.parsed.seatdInbox === true && !queued.isPeer) {
    origin = { ...origin, seatdInbox: true };
  }
  const record: QueueOperationRecord = {
    operation: "enqueue",
    commandUuid: queued.uuid,
    content: messageTextOf(recordField(queued.parsed, "message")),
    reason: undefined,
    origin,
  };
  if (!queued.isPeer) {
    live.drawer.recordQueueOperation(record);
    return undefined;
  }
  const written = live.drawer.persistQueueOperation(record);
  // Only a steer waits for it; a record that could not be written is that steer's to answer.
  written.catch((error: unknown): void => {
    queued.log?.(`seatd-pipe: could not record queued peer message: ${describeError(error)}`);
  });
  return written;
}

export {
  presentUserEntry,
  recordEnqueued,
  sendUserPrompt,
  showSteered,
  submitPeerPrompt,
  takeUnshownSteer,
  waitForRosterSettle,
  wasPresented,
};
