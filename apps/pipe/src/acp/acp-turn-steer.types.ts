import type { AcpAnswer, AcpConnection, JsonRecord, WakeupTranscriptStep } from "./acp.types.ts";
import type { PeerDelivery } from "./acp-peer.types.ts";
import type { OwnPrompt, SentPrompt } from "./acp-prompt-read-match.policy.ts";
import type { PromptReads } from "./acp-prompt-reads.policy.ts";

/*
 * Shapes for steering a running `agy` turn from Desktop's queue: a queued user message, the chain of
 * `session/prompt` requests one Desktop turn has sent, the foreground tool calls a steered message is shown after, and
 * the moment the turn's reply is given while background work still holds the prompt open.
 */

/** Who queued a user message: absent or `human` for a typed turn, `peer` for a peer message, or another kind. */
interface QueuedOrigin {
  readonly kind: string;
}

interface QueuedUserAction {
  readonly kind: "user";
  readonly line: JsonRecord;
  readonly uuid: string;
  readonly isQueued: boolean;
  readonly isProvisional?: true;
  /** Set once Desktop has been shown this message (a steer `agy` refused), so it is never shown twice. */
  readonly isReplayed?: boolean | undefined;
  readonly origin?: QueuedOrigin | undefined;
  readonly peerDelivery?: PeerDelivery | undefined;
  /** A peer's enqueue record as it is written, queued during a turn; it rejects when it could not be written. */
  readonly enqueued?: Promise<void> | undefined;
  /**
   * Set on a peer message whose `dequeue` the bridge wrote before giving it to `agy`, which is the only kind a
   * conversation opened after a crash can owe. A read of one of those is worth marking; of anything else, not.
   */
  readonly isTaken?: boolean | undefined;
  /** Its place among the messages steered into `agy`, by which the ones `agy` turns away go back in order. */
  readonly steerOrder?: number | undefined;
  /**
   * Set on a message sent now while its hooks or a mode change still held it, or while the runner had taken another
   * message for `agy`: the work it stops, the person's message whose turn was running or about to start (none for
   * work `agy` began itself). It stops that work once its hooks let it go, or, when `isAtStart`, as that work's turn
   * starts, whatever still holds it. A later turn is not stopped.
   */
  readonly stopsFor?:
    | { readonly work: QueuedUserAction | undefined; readonly isAtStart?: boolean | undefined }
    | undefined;
  /**
   * Set on a person's message `agy` was given and had not read when its turn was stopped or `agy` exited. `agy` keeps
   * such a message and delivers it with the next prompt of its conversation (agy 1.5.32), so it is given again as the
   * next turn, shown at `agy`'s read (`acp-steer-read.service.ts`), and never stopped, withdrawn or sent now.
   */
  readonly isHeldByAgy?: true | undefined;
  /**
   * Set on a person's message `agy` let go of unread again after it was given back, past a failure: it is not given a
   * third time (`givenBack`), and its answer is an error result saying so, in place of the stopped one
   * (`isAnsweredAsStopped`).
   */
  readonly notRunReason?: string | undefined;
}

/**
 * One `session/prompt` of the running Desktop turn. The head is the request still running, normally the
 * newest steer. Keep even the answered requests linked until their messages are read or the turn ends.
 */
interface ActivePrompt {
  /** The message the prompt carries. */
  readonly uuid: string;
  readonly answer: Promise<AcpAnswer>;
  isAnswered: boolean;
  previous: ActivePrompt | undefined;
}

/** A relay-tagged message awaiting admission or a native intake verdict. */
interface InboxPrompt {
  readonly uuid: string;
  readonly cancels: string[];
  onTaken: (() => void) | undefined;
  /** An ambiguous answer leaves this input's read window open. */
  settling?: Promise<void>;
}

/** An open `agy` tool call: its name, its title (which for a command is the command), and its ACP kind. */
interface OpenTool {
  readonly name: string;
  readonly title: string;
  readonly kind: string;
  readonly scheduleKey?: string | undefined;
  /** For a workflow run, the words `agy` describes its task by. */
  readonly workflowKey?: string | undefined;
}

type BackgroundedStep = Extract<WakeupTranscriptStep, { readonly kind: "tool_result" }>;

/** What ties a command `agy` sent to the background to its call (`acp-turn-background.service.ts`). */
interface BackgroundTies {
  /** Tasks the launch witness ties to a call `agy` has not announced yet, by that call's id, with their result. */
  readonly awaited: Map<string, BackgroundedStep>;
  /** The calls `agy` announced over ACP in the turn. */
  readonly announced: Set<string>;
  /** How many calls `agy`'s transcript says the turn made. */
  callsMade: number;
}

interface TurnSteerState {
  /** Tool calls of the running turn that have not finished or been backgrounded, each with its command. */
  readonly openForegroundTools: Map<string, OpenTool>;
  /** What ties a command of the turn `agy` sent to the background to its call. */
  readonly background: BackgroundTies;
  /**
   * Messages given to `agy` in the running turn that Desktop has not been shown, in the order given. Each is shown once
   * `agy` has read it and no foreground tool awaits its result, never ahead of an earlier one (`showSteered`).
   */
  readonly unshown: QueuedUserAction[];
  /** The messages of `unshown` `agy` has read: its transcript showed the read, or its finished turn says so. */
  readonly readSteers: Set<string>;
  /**
   * The last outstanding prompt's native end_turn, independent of a refused opener.
   * An earlier end_turn is only a handoff and says nothing of the reads.
   */
  nativeFinish: "bare" | "with-usage" | undefined;
  /** Whether this turn's last planner step was cancelled, contradicting a bare end_turn on exit. */
  isPlannerCancelled: boolean;
  /** Whether the last this turn said is that `agy` could not go on, which it then ends as it ends a reply. */
  isNoticeLast?: boolean;
  /** New agent output ends the wait for shutdown evidence so it can be drawn in its own turn. */
  nextOutput?: PromiseWithResolvers<void> | undefined;
  /** The messages `agy` was waiting to read when it finished: a prompt given after its finish is not read by it. */
  readAtFinish: ReadonlySet<string>;
  /**
   * The messages whose last prompt `agy` refused at the door, saying it never took it. A prompt it took it keeps in
   * its queue until it reads it, through a Stop and an exit too, and one it failed with another error it may have
   * held and acted on, so a message given again is a second copy unless its last one was turned away
   * (`sendUserPrompt`).
   */
  readonly turnedAway: Set<string>;
  /**
   * The messages given in a prompt `agy` turned away at the door, the prompt's own and those given with it: a give of
   * the message agy never held, which is none against the message's bound (`givenBack`, `isGivenBackHere`). A give-back
   * counted before it stays, and it spends none; cleared when the message is given again (`sendUserPrompt`).
   */
  readonly turnedAwayGive: Set<string>;
  readonly inboxPrompts: Map<string, InboxPrompt>;
  /** An end_turn on an opener or steer may be a handoff. Final evidence settles both. */
  readonly inboxAtEnd: Set<InboxPrompt>;
  /** These inbox requests did not end natively. Another request's finish cannot prove they were read. */
  readonly inboxByRead: Set<string>;
  activePrompt: ActivePrompt | undefined;
  /**
   * The uuids of the turn's prompts whose read `agy`'s transcript has not shown, in the order they were given, which
   * is the order `agy` reads them in. `agy` writes a prompt's `USER_INPUT` step when it reads it, after any step it
   * was in, so a reply step before it belongs to an earlier thought, and the turn does not end at a reply while it
   * still waits on one of these (`acp-turn-end.service.ts`). A read takes out the prompt it names; one that names
   * none takes the first. A prompt `agy` says it never took leaves at once, since it will not be read. One whose
   * request failed any other way stays, since `agy` may yet read it, though the turn no longer waits for that.
   */
  unreadPrompts: string[];
  /**
   * The prompts `agy` had not read when the last turn ended without its finish (stopped, or past a failed prompt).
   * `agy` keeps them and reads them first with its next prompt (agy 1.5.32), so the next turn waits on them too. A new
   * `agy` holds none of them: what it is given again is given in its own prompt.
   */
  parked: string[];
  /**
   * The prompts given to this `agy` whose read its transcript has not shown, each with the text that read
   * will hold (`acp-prompt-reads.policy.ts`), by which a read is matched to its prompt. It outlives the turn, so a read
   * written late is still matched to its own prompt.
   */
  reads: PromptReads;
  /** The `agy` whose prompts `reads` holds, by its connection, and the conversation it runs (`startReadsOf`). */
  readsOf: { readonly connection: AcpConnection; readonly conversation: string } | undefined;
  /**
   * True once this `agy`'s transcript has shown a read of one of its own prompts: until then a message steered to it
   * for the first time is shown as it is given and not given again. A new `agy` starts it false, whatever the one
   * before it showed: its transcript may not be where the one before it wrote, and a step the one before it wrote late
   * is not its own.
   */
  isAgyWatched: boolean;
  /**
   * The prompts `agy`s before this one on the conversation had not read when they were lost. Whether the next `agy`
   * reads the copies a lost one kept is not known; a read of one of their texts that matches no prompt given to this
   * `agy` is such a copy's read: of the messages it carried that this `agy` was given again, and of no other.
   */
  lostCopies: SentPrompt[];
  /** How many messages have been steered into `agy`, which numbers each one. */
  steerCount: number;
  /** How many reads of its own prompts this conversation's `agy`s have shown: the evidence a give again waits on. */
  ownReads: number;
  /**
   * The texts of the prompts given to this `agy`, read or not (`noteOwnPrompt`): a transcript read of one is a read of
   * its own (`isOwnReadStep`), and a new `agy` starts with none.
   */
  ownBodies: OwnPrompt[];
  /**
   * Each message given again when a turn ended with no read of it seen, with the `agy` it was then with and `ownReads`
   * at that time: it is given again to that same `agy` only once a read of its has been seen since.
   */
  readonly givenBack: Map<string, { readonly connection: AcpConnection; readonly reads: number }>;
  /** Resolved once `agy` has given the turn's reply and only its background work holds `session/prompt` open. */
  replied: PromiseWithResolvers<void> | undefined;
  /**
   * Whether `agy` turned the running turn's opening message away at the door: no message joins that turn then, as it
   * ends as the error that refusal is, and each message waiting runs in a turn of its own (`steerableHead`).
   */
  isOpenerRefused: boolean;
  /** The prompt `agy` still holds open after a turn ended at its reply; `agy` streams its own work under it. */
  heldPrompt: ActivePrompt | undefined;
  /** A held prompt whose `session/cancel` is in flight; the next turn waits for it so `agy` does not refuse it. */
  cancellingPrompt: Promise<AcpAnswer> | undefined;
}

export type {
  ActivePrompt,
  BackgroundedStep,
  BackgroundTies,
  InboxPrompt,
  OpenTool,
  QueuedOrigin,
  QueuedUserAction,
  TurnSteerState,
};
