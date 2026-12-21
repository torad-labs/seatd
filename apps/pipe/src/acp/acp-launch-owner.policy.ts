import type { NamedLaunch } from "./acp-task-lifecycle.types.ts";

/*
 * Whose a witnessed launch is: the one decision by which an invocation takes a launch as its own. It is asked by the
 * turn drawer on the invocation's own connection (`acp-task-launch.service.ts`), and of a row a closed connection
 * left behind (`acp-carried-claims.adapter.ts`), and nothing else gives an invocation a launch.
 *
 * The hook records a launch with the id of the call it was asked about (`acp-launch-witness.policy.ts`). That id, as
 * the launch's own record says it, is the one thing that says whose the launch is: a launch is an invocation's only
 * when its record names the id `agy` gave that invocation's call. A name finds a record and decides nothing. The
 * task's name in particular, which `agy` may give two calls alike, finds a launch that is this invocation's only
 * when that launch's record says so; a launch it finds that was recorded for another call is that call's, and this
 * invocation, shown as a task that is another call's launch, is bound to none for good. The other call keeps its
 * launch.
 *
 * A call's id says which call, and not which use of it: `agy` may use an id again, and its hook records the next
 * use's launch under that id before anything here has been told of that use. What tells one use's launch from
 * another's is the step the hook was asked at, which is the step `agy` names that use's task by. So once `agy` has
 * named an invocation's task, a launch found under its call's id is its only when the launch was announced as that
 * task; one announced as another task, or as none, is not, and is left to the use it was announced for. When that
 * record is read plays no part: no order of events is evidence of whose a launch is. An invocation `agy` has named
 * no task for has no step to be told by, and takes the one launch its id finds while it is its id's only use and
 * its turn has not ended over it: `agy` may use the id again once the turn is over, and what the id finds after
 * that may be the id's next use's (`acp-task-launch.service.ts`).
 *
 * `agy` may leave two calls running under one task name, each announced at that task's step. The name then finds no
 * one launch, and says nothing of whose either is; each launch's own record still names its call. So while the task's
 * name finds more than one launch, an invocation takes, or keeps, only the launch its call's own id finds, announced as
 * that task, and is refused when its id finds none such: what the task's name alone would say is never taken.
 *
 * An invocation `agy` gave no call id that is known here (a task told of by its name alone) is shown, and never
 * takes a launch.
 *
 * What could not be read is not what is absent. While a record under one of the invocation's names is unreadable,
 * nothing is taken by the other name either: the unread record may be the one that says the launch is another's.
 *
 * The decision is of the invocation's own names alone. That the launch is not already another invocation's, and
 * which earlier use of a call id a launch recorded under that id belongs to, is held by whoever keeps the
 * invocations (`launchOf`, `keepEarlierLaunches`, and the claims of a kept folder).
 */

/** What is recorded under the names of one invocation, and what it already holds. */
interface LaunchClaim {
  /** The id `agy` itself gave the invocation's call; nothing for an invocation known by a task's name alone. */
  readonly callId: string | undefined;
  /** The launch the invocation is already bound to, by its token. */
  readonly held: string | undefined;
  /** What is recorded under the call's own id; nothing too when it was not asked, the id naming other uses as well. */
  readonly underCall: NamedLaunch;
  /** What is recorded under the name of the invocation's task; nothing too when it has no task. */
  readonly underTask: NamedLaunch;
  /** The name `agy` gave the invocation's task; nothing while it has named none. */
  readonly task: string | undefined;
}

type LaunchOwnership =
  /** The launch is the invocation's, as far as its own names say. */
  | { readonly kind: "own"; readonly token: string }
  /**
   * `none`: nothing recorded could be its launch. `unknown`: a record under one of its names could not be read, so
   * no launch can be told as its now. `ambiguous`: more than one launch is recorded under its call's id and nothing
   * says which is its.
   */
  | { readonly kind: "none" | "unknown" | "ambiguous" }
  /**
   * What is recorded cannot be one launch of this invocation alone, which is never undone. `rival` is the launch
   * recorded under this invocation's own call id for another call: whoever holds it is refused with it.
   */
  | { readonly kind: "refused"; readonly rival: string | undefined };

type Recorded = Exclude<NamedLaunch, string | undefined>;

function isRecorded(found: NamedLaunch): found is Recorded {
  return found !== undefined && found !== "ambiguous" && found !== "unreadable";
}

/**
 * Whether a launch found under the call's own id can be this invocation's: it was announced as the task `agy` named
 * the invocation's, or `agy` has named none for it yet.
 */
function isTied(claim: LaunchClaim, found: Recorded): boolean {
  return claim.task === undefined || found.task === claim.task;
}

/** The launches the invocation's names and its own binding name, by their tokens. */
function tokensOf(claim: LaunchClaim): ReadonlySet<string> {
  const { underCall, underTask } = claim;
  const tokens = new Set<string>();
  if (isRecorded(underCall) && isTied(claim, underCall)) {
    tokens.add(underCall.token);
  }
  if (isRecorded(underTask)) {
    tokens.add(underTask.token);
  }
  if (claim.held !== undefined) {
    tokens.add(claim.held);
  }
  return tokens;
}

/** Why what is recorded cannot be one launch of the invocation of the call `callId` alone; nothing when it can. */
function refusalOf(claim: LaunchClaim, callId: string): LaunchOwnership | undefined {
  const { underCall, underTask } = claim;
  if (isRecorded(underTask) && underTask.callId !== callId) {
    // Its task's name found a launch recorded for another call: that call's, whatever `agy` named this one's task.
    return { kind: "refused", rival: undefined };
  }
  if (isRecorded(underCall) && underCall.callId !== callId) {
    return { kind: "refused", rival: underCall.token };
  }
  if (tokensOf(claim).size > 1) {
    return { kind: "refused", rival: undefined };
  }
  return undefined;
}

/**
 * Whether, while its task's name finds more than one launch, the invocation's own call id finds the one launch that is
 * its: recorded for its call, announced as its task, and the one it holds when it holds one.
 */
function isOwnAmidShared(claim: LaunchClaim): boolean {
  const { underCall } = claim;
  return (
    isRecorded(underCall) &&
    claim.task !== undefined &&
    underCall.callId === claim.callId &&
    underCall.task === claim.task &&
    (claim.held === undefined || claim.held === underCall.token)
  );
}

/** Whose the launch recorded under an invocation's names is, by those names and that launch's own record alone. */
function launchOwnershipOf(claim: LaunchClaim): LaunchOwnership {
  if (claim.underTask === "ambiguous") {
    // More than one launch claims its task's name: only its call's own id can say which, if any, is its.
    if (!isOwnAmidShared(claim)) {
      return { kind: "refused", rival: undefined };
    }
    return launchOwnershipOf({ ...claim, underTask: undefined });
  }
  const { callId, held, underCall, underTask } = claim;
  if (callId === undefined) {
    return { kind: "none" };
  }
  const refusal = refusalOf(claim, callId);
  if (refusal !== undefined) {
    return refusal;
  }
  if (held !== undefined) {
    return { kind: "own", token: held };
  }
  if (underCall === "unreadable" || underTask === "unreadable") {
    return { kind: "unknown" };
  }
  const [token] = tokensOf(claim);
  if (token !== undefined) {
    return { kind: "own", token };
  }
  if (underCall === "ambiguous") {
    return { kind: "ambiguous" };
  }
  return { kind: "none" };
}

export type { LaunchClaim, LaunchOwnership };
export { launchOwnershipOf };
