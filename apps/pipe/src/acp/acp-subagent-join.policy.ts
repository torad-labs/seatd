/*
 * Which subagent row a conversation `agy` acknowledged in the parent's transcript is attributed to
 * (`acp-subagent-bindings.service.ts`). An attribution is the join of an acknowledgement and a row, and it is made
 * on its whole key or not at all:
 * - the parent conversation whose transcript holds the acknowledgement, and the connection that read it. Another
 *   conversation counts its steps from the start again, and another connection has rows of its own, so an
 *   acknowledgement read for either is no row's here;
 * - the step of that transcript the acknowledgement is. One step acknowledges one spawn;
 * - the id `agy` gave the spawn's call, which is the row's own and never the face Desktop is shown for it. The
 *   transcript names no call, so the two sides meet only by elimination: one acknowledgement held, one spawn that
 *   could own it. Which spawns could is fixed when the acknowledgement is read: every spawn of the connection no
 *   conversation was proven for by then, whether its row still runs or has ended. A spawn leaves that set only on
 *   evidence that it is another conversation's: `agy` naming it through the driver. Its row ending proves nothing of
 *   whose the acknowledgement was, so a spawn that ended unnamed stays a candidate, and an acknowledgement it could
 *   own is not the last running row's for want of another. Any part of the key missing, or more than one of either
 *   side, attributes nothing: the order rows or acknowledgements came in decides nothing. An attribution lets a
 *   report end its row. It is never what a stop cancels on: that takes the conversation `agy` named through the
 *   driver, on the spawn's own call.
 */

/** Whose rows a drawer holds: the parent conversation's, on the connection the drawer draws. */
interface TranscriptScope {
  readonly parentConversationId: string;
  readonly generation: string | undefined;
}

/** A spawn `agy` acknowledged in the parent's transcript, as the watcher read it. */
interface SubagentAcknowledgement {
  /** The conversation whose transcript the step was read from, and the connection it was watched for. */
  readonly parentConversationId: string | undefined;
  readonly generation: string | undefined;
  /** The step of that transcript the acknowledgement is. */
  readonly stepIndex: number | undefined;
  /** The conversation it says the spawn made. */
  readonly conversationId: string;
}

/** A spawn no conversation is proven for, by the invocation it is of. */
interface SpawnCandidate {
  readonly taskId: string;
  /** The id `agy` gave the spawn's call; none for a row tied to no call. */
  readonly invocationId: string | undefined;
  /** True once the spawn's row has ended, with no conversation proven for it. */
  readonly hasEnded: boolean;
}

/** An acknowledgement of this drawer's own transcript and connection, whose row is not settled yet. */
interface HeldAcknowledgement {
  readonly stepIndex: number;
  readonly conversationId: string;
  /**
   * The spawns that could own it: those no conversation was proven for when it was read, running or ended, less any
   * `agy` has since named through the driver as another conversation's.
   */
  readonly candidates: readonly SpawnCandidate[];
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
 * What a group of held acknowledgements and the spawns that could own them come to:
 * - `bound`: one of each, the spawn still running, on a whole key;
 * - `waiting`: fewer acknowledgements than spawns that could own them. The rest may still come, or `agy` may name one
 *   of the spawns through the driver;
 * - `unpaired`: as many acknowledgements as spawns, or more, and no one pairing. Each spawn has had its
 *   acknowledgement, so it takes no later one and the next spawn's is told from theirs; those still running stay as
 *   they are until `agy` names one through the driver. One acknowledgement whose one spawn has ended is this too;
 * - `unowned`: nothing held has a spawn that could own it.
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

/** The spawns any of the acknowledgements could be of, each once. */
function candidatesOf(held: readonly HeldAcknowledgement[]): readonly SpawnCandidate[] {
  const byTask = new Map<string, SpawnCandidate>();
  for (const acknowledgement of held) {
    for (const candidate of acknowledgement.candidates) {
      byTask.set(candidate.taskId, candidate);
    }
  }
  return [...byTask.values()];
}

/**
 * The acknowledgements in groups that share no spawn: any two that one spawn could own are in one group, with every
 * other that shares a spawn with either. What one group comes to says nothing of another.
 */
function groupsOf(held: readonly HeldAcknowledgement[]): readonly (readonly HeldAcknowledgement[])[] {
  let groups: readonly {
    readonly tasks: ReadonlySet<string>;
    readonly members: readonly HeldAcknowledgement[];
  }[] = [];
  for (const acknowledgement of held) {
    const own = acknowledgement.candidates.map((candidate) => candidate.taskId);
    const sharing = groups.filter((group) => own.some((taskId) => group.tasks.has(taskId)));
    const joined = {
      tasks: new Set([...sharing.flatMap((group) => [...group.tasks]), ...own]),
      members: [...sharing.flatMap((group) => group.members), acknowledgement],
    };
    groups = [...groups.filter((group) => !sharing.includes(group)), joined];
  }
  return groups.map((group) => group.members);
}

/** Joins one group of held acknowledgements against the spawns that could own them. */
function joinOf(options: {
  readonly scope: TranscriptScope;
  readonly held: readonly HeldAcknowledgement[];
}): JoinVerdict {
  const { scope } = options;
  const held = options.held.filter((kept) => kept.candidates.length > 0);
  if (held.length === 0) {
    return { kind: "unowned" };
  }
  const candidates = candidatesOf(held);
  if (held.length < candidates.length) {
    return { kind: "waiting" };
  }
  const [acknowledgement] = held;
  const [spawn] = candidates;
  const { parentConversationId, generation } = scope;
  if (
    held.length !== 1 ||
    candidates.length !== 1 ||
    acknowledgement === undefined ||
    spawn === undefined ||
    spawn.hasEnded ||
    spawn.invocationId === undefined ||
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

export type {
  HeldAcknowledgement,
  JoinVerdict,
  SpawnCandidate,
  SubagentAcknowledgement,
  SubagentJoin,
  TranscriptScope,
};
export { groupsOf, joinOf, readAcknowledgement };
