import type { AcpAnswer, JsonRecord, WakeupTranscriptStep } from "./acp.types.ts";
import type { PeerDelivery } from "./acp-peer.types.ts";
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
   * Set on a message sent now while its hooks or a mode change still held it: the work it stops once they let it go,
   * the person's message whose turn was running (none for work `agy` began itself). A later turn is not stopped.
   */
  readonly stopsFor?: { readonly work: QueuedUserAction | undefined } | undefined;
  /**
   * Set on a person's message `agy` was given and had not read when its turn was stopped or `agy` exited. `agy` keeps
   * such a message and delivers it with the next prompt of its conversation (agy 1.5.32), so it is given again as the
   * next turn, shown at `agy`'s read (`acp-steer-read.service.ts`), and never stopped, withdrawn or sent now.
   */
  readonly isHeldByAgy?: true | undefined;
}

/**
 * One `session/prompt` of the running Desktop turn. A steer sends a newer prompt on the same session and links
 * the one it superseded, so a refused steer falls back to it; only the newest prompt's answer ends the turn.
 */
interface ActivePrompt {
  /** The message the prompt carries. */
  readonly uuid: string;
  readonly answer: Promise<AcpAnswer>;
  previous: ActivePrompt | undefined;
}

/** A relay-tagged message awaiting admission or a native intake verdict. */
interface InboxPrompt {
  readonly uuid: string;
  readonly cancels: string[];
  onTaken: (() => void) | undefined;
}

/** An open `agy` tool call: its name, its title (which for a command is the command), and its ACP kind. */
interface OpenTool {
  readonly name: string;
  readonly title: string;
  readonly kind: string;
  readonly scheduleKey?: string | undefined;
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
   * True once `agy` finished the turn: it answered the turn's newest prompt `end_turn`, which it does only once it has
   * read every prompt it was given. An `end_turn` on a prompt a newer one had replaced is `agy` making way for that
   * one, not a finish, and says nothing of the reads.
   */
  isFinishedByAgy: boolean;
  /**
   * The turn's prompts the `agy` holding them was gone before answering (`ended`). It parked what it had not read of
   * them on disk, for the `agy` resuming its conversation; a steered message among them is given again even when the
   * turn went on with such an `agy` and failed a later prompt.
   */
  readonly endedPrompts: Set<string>;
  /**
   * The messages whose last prompt `agy` turned away, saying it never took it (`isPromptNotAdmitted`). Every other
   * prompt `agy` keeps in its queue until it reads it, through a failure, a Stop and an exit too, so a message given
   * again is a second copy unless its last one was turned away (`sendUserPrompt`).
   */
  readonly turnedAway: Set<string>;
  readonly inboxPrompts: Map<string, InboxPrompt>;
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
   * The prompts `agy` had not read when the last turn ended without its finish (stopped, past a failed prompt, or
   * exited). `agy` keeps them and reads them first with the next prompt of its conversation, also after it is resumed
   * (agy 1.5.32), so the next turn waits on them too.
   */
  parked: string[];
  /**
   * The prompts given to this `agy` conversation whose read its transcript has not shown, each with the text that read
   * will hold (`acp-prompt-reads.policy.ts`), by which a read is matched to its prompt. It outlives the turn, so a read
   * written late is still matched to its own prompt.
   */
  reads: PromptReads;
  /** How many messages have been steered into `agy`, which numbers each one. */
  steerCount: number;
  /** Resolved once `agy` has given the turn's reply and only its background work holds `session/prompt` open. */
  replied: PromiseWithResolvers<void> | undefined;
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
