import { messageOf } from "@seatd/protocol/thrown-error";
import type { AgentAnswer, JsonRecord } from "./acp.types.ts";
import { takeHookContext } from "./acp-hook-admission.policy.ts";
import { isInboxEntry } from "./acp-inbox-cancel.service.ts";
import { recordField, stringField } from "./acp-json.policy.ts";
import type { LiveSession } from "./acp-open.service.ts";
import { markPeersTold } from "./acp-peer-marks.service.ts";
import { warnPerson } from "./acp-person-notice.service.ts";
import { promptBlocksOf, savingOrWarning } from "./acp-prompt-blocks.policy.ts";
import { withPromptSent } from "./acp-prompt-reads.policy.ts";
import { noteOwnPrompt, startReadsOf } from "./acp-read-table.service.ts";
import { noteFirstPrompt } from "./acp-session-context.service.ts";
import { writeSessionCursor } from "./acp-session-cursor.service.ts";
import type { AcpSessionState } from "./acp-session-mcp.service.ts";
import { expandedContentOf } from "./acp-skill-invocation.policy.ts";
import { messageTextOf } from "./acp-transcript.policy.ts";
import type { QueueOperationRecord } from "./acp-turn-drawer.types.ts";
import type { QueuedUserAction, TurnSteerState } from "./acp-turn-steer.types.ts";
import { isTypedTurn } from "./acp-typed-turn.policy.ts";
import {
  inboxAuthorOf,
  inboxQueuedOrigin,
  recordedAuthorOf,
  userReplayFrame,
} from "./acp-user-author.policy.ts";
import type { AgyContext, AttachedFile } from "./agy-connection.types.ts";

/*
 * Turns one queued Desktop user message into what `agy` and Desktop see: the queue `dequeue` record, the user
 * replay frame and transcript line (once per message, even when a refused steer re-queues it; for a message steered
 * into a running turn, once `agy` has read it, `acp-steer-read.service.ts`), and the prompt `agy` is given. That holds
 * the person's words and nothing else as the person's message: what another model said before, the refreshed skills and
 * what the hooks add are told beside it (`AgyPrompt.context`), so `agy` never takes them for the person's. A typed
 * Claude skill is given as its body (`acp-skill-invocation.policy.ts`), decided on Desktop's content as sent and only
 * when the user typed it (`acp-typed-turn.policy.ts`).
 */

/**
 * What stands between two messages given in one prompt: a block of its own, no words, which `agy`'s read holds as it
 * holds every text block, so the read still matches the prompt (`acp-prompt-reads.policy.ts`).
 */
const JOIN_BLOCK: JsonRecord = { type: "text", text: "\n\n" };
/** The user entries Desktop was shown, from the moment each is, so that none is shown twice while its row is written. */
const replayedUserEntries = new WeakSet<QueuedUserAction>();

/** The blocks of a message's own content: a typed Claude skill is given as its body, an attached file as where it is kept. */
function messageBlocksOf(state: AcpSessionState, live: LiveSession, entry: QueuedUserAction): JsonRecord[] {
  let content = recordField(entry.line, "message")?.content;
  if (isTypedTurn(entry)) {
    content = expandedContentOf(content, state.discovered?.commands ?? []);
  }
  const save = savingOrWarning(
    (file: AttachedFile): string => live.connection.saveAttached(file),
    (warning: string): void => warnPerson(state, warning),
  );
  return promptBlocksOf(content, save);
}

/** What `agy` is told with the person's message that the person did not say, each thing once. */
function takeContext(state: AcpSessionState, live: LiveSession, entry: QueuedUserAction): AgyContext[] {
  const { pendingHandoff: handoff, pendingSkillsRefresh: skillsRefresh } = state;
  state.pendingHandoff = undefined;
  state.pendingSkillsRefresh = undefined;
  const context: AgyContext[] = [];
  if (handoff !== undefined) {
    if (!live.isFreshAgySession && handoff.peerUuids.length > 0) {
      state.deps.log(
        `seatd-pipe: replaying ${handoff.peerUuids.length} peer message(s); no read recorded for this agy conversation`,
      );
    }
    context.push({
      text: handoff.text,
      onTold: (): void => {
        if (state.live !== live) {
          return;
        }
        if (live.pendingHistoryAfter !== undefined) {
          live.pendingHistoryAfter = undefined;
          writeSessionCursor(state, live);
        }
        markPeersTold(state, live, handoff.peerUuids);
      },
    });
  }
  if (skillsRefresh !== undefined) {
    context.push({ text: skillsRefresh });
  }
  context.push(...takeHookContext(state.hookState, entry.line).map((text) => ({ text, isForMessage: true })));
  return context;
}

/** Whether Desktop was shown `entry` and the transcript holds it, which happens once however often it is queued. */
function wasPresented(entry: QueuedUserAction): boolean {
  return entry.isReplayed === true || replayedUserEntries.has(entry);
}

/** Shows Desktop the message it is about to run. */
async function presentUserEntry(
  state: AcpSessionState,
  live: LiveSession,
  entry: QueuedUserAction,
): Promise<void> {
  const message = recordField(entry.line, "message") ?? { role: "user", content: "" };
  if (wasPresented(entry)) {
    return;
  }
  replayedUserEntries.add(entry);
  if (entry.isQueued && !isInboxEntry(entry)) {
    live.drawer.recordQueueOperation({
      operation: "dequeue",
      commandUuid: entry.uuid,
      content: undefined,
      reason: undefined,
    });
  }
  // The frame and the row's marks are read from the one line, so Desktop is told the same author both times.
  state.deps.writeLine(userReplayFrame(live.sessionId, entry.line, { uuid: entry.uuid }));
  let author = recordedAuthorOf(entry.line);
  if (isInboxEntry(entry)) {
    // A new conversation needs the history; the native conversation that took it already has these words.
    const note = { agySessionId: live.agySessionId, isIntakePending: entry.isProvisional === true };
    author = inboxAuthorOf(entry.line, note);
  }
  await live.drawer.persistUser(entry.uuid, message, author);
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
): Promise<AgentAnswer> {
  const blocks = [
    ...messageBlocksOf(state, live, entry),
    ...joined.flatMap((held) => [JOIN_BLOCK, ...messageBlocksOf(state, live, held)]),
  ];
  const context = takeContext(state, live, entry);
  noteFirstPrompt(state, live, [...context.map(({ text }) => ({ type: "text", text })), ...blocks]);
  if (state.dispatching?.entry === entry) {
    state.dispatching.phase = "given";
  }
  // Before it goes: `agy` may write that it read the prompt at any moment after. A change made as the `agy` before
  // went idle is told first, so the message is given only once the change was answered.
  live.drawer.handOver();
  const others = joined.map((held) => held.uuid);
  const isPlan = state.permissionMode === "plan";
  startReadsOf(state, live);
  noteOwnPrompt(state.steer, blocks, { isPlanMode: isPlan });
  state.steer.reads = withPromptSent(state.steer.reads, entry.uuid, blocks, {
    joined: others,
    isPlanMode: isPlan,
  });
  state.interaction.dispatch(live.connection, [entry.uuid, ...others]);
  const isNow = entry.origin?.kind !== "peer" && stringField(entry.line, "priority") === "now";
  return live.connection.prompt({ uuid: entry.uuid, blocks, context, isPlan, ...(isNow && { isNow }) });
}

/** A peer is given its prompt only after its user line is written; the returned answer may still be pending. */
async function submitPeerPrompt(
  state: AcpSessionState,
  live: LiveSession,
  entry: QueuedUserAction,
  delivery: NonNullable<QueuedUserAction["peerDelivery"]>,
): Promise<{ readonly answer: Promise<AgentAnswer> } | undefined> {
  let submitted: { readonly answer: Promise<AgentAnswer> } | undefined;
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
 * Shows Desktop `entry` as the person's own message in the middle of what `agy` says: its `dequeue` record and its
 * echo, after the text `agy` said before it, which `pause_turn` commits without telling Desktop the turn ended.
 */
function showSaid(state: AcpSessionState, live: LiveSession, entry: QueuedUserAction): void {
  live.drawer.flushOpenMessage();
  presentUserEntry(state, live, entry).catch((error: unknown): void =>
    state.deps.log(`seatd-pipe: could not write a user message's line: ${messageOf(error)}`),
  );
}

/**
 * Shows Desktop each message given to `agy` that `agy` has read, in the order given, and each the person said that is
 * not for `agy` (`TurnSteerState.said`). None is shown ahead of an earlier one `agy` has not read, nor while a
 * foreground tool's result, which comes first, is still to be drawn.
 */
function showSteered(state: AcpSessionState, live: LiveSession | undefined = state.live): void {
  const { steer } = state;
  if (live === undefined || steer.openForegroundTools.size > 0) {
    return;
  }
  for (const said of steer.said.splice(0)) {
    showSaid(state, live, said);
  }
  let [next] = steer.unshown;
  while (next !== undefined && isReadSteer(steer, next)) {
    steer.unshown.shift();
    steer.readSteers.delete(next.uuid);
    showSaid(state, live, next);
    [next] = steer.unshown;
  }
}

/**
 * `entry` is the person's own words and no message for `agy`: Desktop is shown it now, while a turn runs or not, so it
 * never waits in Desktop's queue as one still to send. Only a foreground tool's result is drawn first.
 */
function showOnceSaid(state: AcpSessionState, entry: QueuedUserAction): void {
  state.steer.said.push(entry);
  showSteered(state);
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
    origin = inboxQueuedOrigin(origin);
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
    queued.log?.(`seatd-pipe: could not record queued peer message: ${messageOf(error)}`);
  });
  return written;
}

export {
  presentUserEntry,
  recordEnqueued,
  sendUserPrompt,
  showOnceSaid,
  showSaid,
  showSteered,
  submitPeerPrompt,
  takeUnshownSteer,
  wasPresented,
};
