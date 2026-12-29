import type { AgentAnswer, AgyConnection, JsonRecord, WakeupTranscriptStep } from "./acp.types.ts";
import type { PeerDelivery } from "./acp-peer.types.ts";
import type { OwnPrompt } from "./acp-prompt-read-match.policy.ts";
import type { PromptReads } from "./acp-prompt-reads.policy.ts";

/*
 * Shapes for steering a running `agy` turn from Desktop's queue: a queued user message, the chain of
 * prompts one Desktop turn has sent, the foreground tool calls a steered message is shown after, and
 * the moment the turn's reply is given while background work still holds the prompt open.
 */

/** Who queued a user message: absent or `human` for a typed turn, `peer` for a peer message, or another kind. */
interface QueuedOrigin {
  readonly kind: string;
  /** The schedule a wake-up is of, by which a stopped schedule's waiting wake-ups are withdrawn. */
  readonly taskId?: string | undefined;
}

interface QueuedUserAction {
  readonly kind: "user";
  readonly line: JsonRecord;
  readonly uuid: string;
  readonly isQueued: boolean;
  readonly isProvisional?: true;
  /** Set once Desktop has been shown this message (a steer given back), so it is never shown twice. */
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
  /** Its place among the messages steered into `agy`, by which the ones given back go back in order. */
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
   * Set on a message `agy` was given and had not read when its turn was stopped or `agy` exited: it is given
   * again as the next turn, at once, and shown at `agy`'s read (`acp-steer-read.service.ts`).
   */
  readonly isGivenAgain?: true | undefined;
  /**
   * Set on a message `agy` let go of unread again after it was given back, past a failure, when the person is not
   * shown it (`settleUnread`): it is not given a third time (`givenBack`), and its answer is an error result saying
   * so, in place of the stopped one (`isAnsweredAsStopped`).
   */
  readonly notRunReason?: string | undefined;
}

/**
 * One prompt of the running Desktop turn. The head is the request still running, normally the
 * newest steer. Keep even the answered requests linked until their messages are read or the turn ends.
 */
interface ActivePrompt {
  /** A steer while this request owns it. Absent on openers and once reclaimed from the adapter. */
  steer?: QueuedUserAction | undefined;
  /** The message the prompt carries. */
  readonly uuid: string;
  readonly answer: Promise<AgentAnswer>;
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

/** An open `agy` tool call: its name, its title (which for a command is the command), and its kind. */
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
  /** The calls `agy` announced through the driver in the turn. */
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
   * Messages that are the person's own words and not for `agy`, such as a card's choice typed out, which Desktop has
   * not been shown. Each is shown as soon as no foreground tool awaits its result (`showOnceSaid`).
   */
  readonly said: QueuedUserAction[];
  /**
   * `agy` finished the turn on its last outstanding prompt. An earlier finish is a handoff and says nothing of reads.
   */
  hasFinished: boolean;
  /** The messages `agy` was waiting to read when it finished: a prompt given after its finish is not read by it. */
  readAtFinish: ReadonlySet<string>;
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
   * none takes the first.
   */
  unreadPrompts: string[];
  /**
   * The prompts given to this `agy` whose read its transcript has not shown, each with the text that read
   * will hold (`acp-prompt-reads.policy.ts`), by which a read is matched to its prompt. It outlives the turn, so a read
   * written late is still matched to its own prompt.
   */
  reads: PromptReads;
  /** The `agy` whose prompts `reads` holds, by its connection, and the conversation it runs (`startReadsOf`). */
  readsOf: { readonly connection: AgyConnection; readonly conversation: string } | undefined;
  /**
   * True once this `agy`'s transcript has shown a read of one of its own prompts: until then a message steered to it
   * for the first time is shown as it is given and not given again. A new `agy` starts it false, whatever the one
   * before it showed: its transcript may not be where the one before it wrote, and a step the one before it wrote late
   * is not its own.
   */
  isAgyWatched: boolean;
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
  readonly givenBack: Map<string, { readonly connection: AgyConnection; readonly reads: number }>;
  /** Resolved once `agy` has given the turn's reply and only its background work holds the prompt open. */
  replied: PromiseWithResolvers<void> | undefined;
  /** The prompt `agy` still holds open after a turn ended at its reply; `agy` streams its own work under it. */
  heldPrompt: ActivePrompt | undefined;
  /** A held prompt `agy` was told to stop and has not answered yet; the next turn waits for it. */
  cancellingPrompt: Promise<AgentAnswer> | undefined;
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
