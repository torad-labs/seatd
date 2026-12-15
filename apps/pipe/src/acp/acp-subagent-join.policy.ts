/*
 * Which subagent row a conversation `agy` acknowledged in the parent's transcript is attributed to
 * (`acp-subagent-bindings.service.ts`). An attribution is the join of an acknowledgement and a row, and it is made
 * on its whole key or not at all:
 * - the parent conversation whose transcript holds the acknowledgement, and the connection that read it. Another
 *   conversation counts its steps from the start again, and another connection has rows of its own, so an
 *   acknowledgement read for either is no row's here;
 * - the step of that transcript the acknowledgement is. One step acknowledges one spawn;
 * - the id `agy` gave the spawn's call, which is the row's own and never the face Desktop is shown for it.
 * The transcript names no call, so the two sides meet only by elimination: one acknowledgement held, one row that
 * could own it. Any part of the key missing, or more than one of either, attributes nothing: the order rows or
 * acknowledgements came in decides nothing. An attribution lets a report end its row. It is never what a stop
 * cancels on: that takes the conversation `agy` named over ACP, on the spawn's own call.
 */

/** Whose transcript a step was read from: the parent conversation, and the connection it was watched for. */
interface TranscriptScope {
  readonly parentConversationId: string | undefined;
  readonly generation: string | undefined;
}

/** A spawn `agy` acknowledged in the parent's transcript, as the watcher read it. */
interface SubagentAcknowledgement extends TranscriptScope {
  /** The step of that transcript the acknowledgement is. */
  readonly stepIndex: number | undefined;
  /** The conversation it says the spawn made. */
  readonly conversationId: string;
}

/** An acknowledgement of this drawer's own transcript and connection, whose row is not settled yet. */
interface HeldAcknowledgement {
  readonly stepIndex: number;
  readonly conversationId: string;
}

/** A subagent row no conversation is proven for, by the invocation it is of. */
interface UnnamedSpawn {
  readonly taskId: string;
  /** The id `agy` gave the spawn's call; none for a row tied to no call. */
  readonly invocationId: string | undefined;
}

/** The whole key of one attribution, and the row and conversation it joined. */
interface SubagentJoin {
  readonly parentConversationId: string;
  readonly generation: string;
  readonly stepIndex: number;
  readonly invocationId: string;
  readonly conversationId: string;
  readonly taskId: string;
}

/**
 * What an acknowledgement is to the drawer it reached:
 * - `own`: of the drawer's own conversation and connection, at a step of that transcript;
 * - `foreign`: read from another conversation's transcript, or for another connection;
 * - `incomplete`: a part of its key is missing, here or in the acknowledgement.
 */
type AcknowledgementReading =
  | { readonly kind: "own"; readonly stepIndex: number }
  | { readonly kind: "foreign" }
  | { readonly kind: "incomplete" };

/**
 * What the held acknowledgements and the rows that could own them come to:
 * - `bound`: one of each, on a whole key;
 * - `waiting`: fewer acknowledgements than rows, and the rest may still come;
 * - `unpaired`: a set no one can pair. Its rows take no later acknowledgement, so the next spawn's is told from
 *   theirs, and stay as they are until `agy` names one over ACP;
 * - `unowned`: no row is left that an acknowledgement could be of.
 */
type JoinVerdict =
  | { readonly kind: "bound"; readonly join: SubagentJoin }
  | { readonly kind: "waiting" }
  | { readonly kind: "unpaired" }
  | { readonly kind: "unowned" };

/** Reads an acknowledgement against the scope of the drawer it reached. */
function readAcknowledgement(
  acknowledgement: SubagentAcknowledgement,
  scope: TranscriptScope,
): AcknowledgementReading {
  const { parentConversationId, generation, stepIndex } = acknowledgement;
  if (
    parentConversationId === undefined ||
    generation === undefined ||
    scope.parentConversationId === undefined ||
    scope.generation === undefined ||
    stepIndex === undefined ||
    !Number.isSafeInteger(stepIndex) ||
    stepIndex < 0
  ) {
    return { kind: "incomplete" };
  }
  if (parentConversationId !== scope.parentConversationId || generation !== scope.generation) {
    return { kind: "foreign" };
  }
  return { kind: "own", stepIndex };
}

/** Joins the acknowledgements held against the rows that could own them. */
function joinOf(options: {
  readonly scope: TranscriptScope;
  readonly held: readonly HeldAcknowledgement[];
  readonly unnamed: readonly UnnamedSpawn[];
}): JoinVerdict {
  const { scope, held, unnamed } = options;
  if (unnamed.length === 0) {
    return { kind: "unowned" };
  }
  if (held.length < unnamed.length) {
    return { kind: "waiting" };
  }
  const [acknowledgement] = held;
  const [spawn] = unnamed;
  const { parentConversationId, generation } = scope;
  if (
    held.length !== 1 ||
    unnamed.length !== 1 ||
    acknowledgement === undefined ||
    spawn?.invocationId === undefined ||
    parentConversationId === undefined ||
    generation === undefined
  ) {
    return { kind: "unpaired" };
  }
  return {
    kind: "bound",
    join: {
      parentConversationId,
      generation,
      stepIndex: acknowledgement.stepIndex,
      invocationId: spawn.invocationId,
      conversationId: acknowledgement.conversationId,
      taskId: spawn.taskId,
    },
  };
}

export type { AcknowledgementReading, JoinVerdict, SubagentAcknowledgement, SubagentJoin, TranscriptScope };
export { joinOf, readAcknowledgement };
