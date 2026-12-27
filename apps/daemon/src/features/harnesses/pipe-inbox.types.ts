import type { RecordRule } from "#kernel/record-rules.ts";
/*
 * The shape of `pipeInbox`, a pipe seat's inbox as profile data (docs/harness-profiles.md section 14). Its reader and its
 * lines are pipe-inbox.policy.ts.
 */

/** A line's template, as JSON. */
export type PipeLineTemplate = Readonly<Record<string, unknown>>;

/**
 * A record whose fields equal `match` (a dotted name reaches into an object). With `each`, the record's list at that
 * name is read item by item, and an item whose fields equal `where` counts; `field` is read on the item, else on the
 * record.
 */
export type PipeRecordRule = RecordRule;

/** A record that names nothing, known by its fields alone. */
export interface PipeRecordMatch {
  readonly match: Readonly<Record<string, string>>;
}

export interface PipeInboxRecords {
  readonly started: readonly PipeRecordRule[];
  readonly absorbed: readonly PipeRecordRule[];
  readonly dropped: readonly PipeRecordRule[];
  readonly withdrawn?: readonly PipeRecordRule[];
  readonly uncertain?: readonly PipeRecordRule[];
  readonly provisional?: readonly PipeRecordMatch[];
  readonly queued: readonly PipeRecordRule[];
  /** The field a scoped bridge uses to name the UUID on an enqueue. */
  readonly queuedUuidField?: string | undefined;
  /**
   * What the program writes when a message leaves its queue, naming none: written after a cancel, it says the cancel
   * was acted on. Empty: a cancel is judged only once `cancelSettleMs` has passed.
   */
  readonly dequeued: readonly PipeRecordMatch[];
  /** A tool use the running turn started, and its result: one started with no result yet still runs. */
  readonly toolStarted: readonly PipeRecordRule[];
  readonly toolEnded: readonly PipeRecordRule[];
}

export interface PipeInbox {
  /** A message as a person's own turn: `{text}` and `{uuid}`. */
  readonly message: PipeLineTemplate;
  /** The same message sent ahead of the running turn, under a new uuid: `{text}` and `{uuid}`. */
  readonly sendNow: PipeLineTemplate;
  /**
   * What `message` and `sendNow` also hold when a program wrote the message, so the program takes it for no person's
   * words. It holds no slot, and never replaces a field of theirs. Absent: the program is not told.
   */
  readonly program?: PipeLineTemplate | undefined;
  /** Takes a queued message back by its uuid: `{uuid}` and `{request}`. */
  readonly cancel: PipeLineTemplate;
  /** Stops the running turn: `{request}`. Absent: seatd cannot stop the program's turns. */
  readonly interrupt?: PipeLineTemplate | undefined;
  /**
   * Moves a running tool use to the background, so a message sent now runs at once while the tool goes on: `{toolUse}`
   * and `{request}`, written after a message sent now for each tool use `records.toolStarted` shows running. Absent:
   * nothing is moved, and the program does with the running tool what it does.
   */
  readonly detach?: PipeLineTemplate | undefined;
  /**
   * How long after a cancel is written a message the transcript never shows taken counts as taken back, when no
   * `dequeued` record comes sooner.
   */
  readonly cancelSettleMs: number;
  /**
   * How long words must wait in the program's queue, untaken, before they count as queued mid-turn: an idle session
   * writes the enqueue a moment before the record of the turn it starts, and a look between them is no hold.
   */
  readonly queuedAfterMs: number;
  readonly records: PipeInboxRecords;
}

/** What one record says of a message, or nothing. */
export type PipeRecordFact =
  | {
      readonly kind: "started" | "absorbed" | "dropped" | "uncertain";
      readonly uuid: string;
      readonly isWithdrawal?: true;
    }
  | { readonly kind: "queued"; readonly text: string; readonly uuid?: string };

/** The values that fill a line's slots. */
export interface PipeSlotValues {
  readonly text?: string | undefined;
  readonly uuid?: string | undefined;
  readonly request?: string | undefined;
  readonly toolUse?: string | undefined;
}
