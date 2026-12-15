import type { ProcessFacts } from "@seatd/host/process-facts.port";
import { type GroupPresence, groupPresenceOf } from "./acp-command-stop.policy.ts";
import { errorCode } from "./acp-error.policy.ts";

/*
 * Whether the system still has a process group, for the command stop and its watch (`acp-command-stop.adapter.ts`).
 * The group is named by its number alone: this says what the system has under that number now, never whose it is.
 * That is verified, before anything is signalled, by the caller.
 *
 * `gone` is said only on the system's own word: asked with a signal that is none, it answers that it has no group of
 * the number (`groupPresenceOf`, `acp-command-stop.policy.ts`). Nothing else says it. A group whose processes have
 * all exited and are not yet reaped is one the system still has: it is `known` until they are reaped, and gone then.
 *
 * What the host reads of this user's processes says one thing more of a group, and only that: a process of it that
 * is seen running does run (`isMemberSeenRunning`). Seeing none is no evidence of anything. A read of processes can
 * leave one out, and so can the next, so it never says a group has ended.
 *
 * Both are the host's own reads, made in the turn they are asked in: nothing here starts or waits on another
 * program, so a stop is never held up by one.
 */

/** What the system says of a group: it has one of the number (`known`), or it has none (`gone`). */
type GroupState = GroupPresence;

/** What is asked of the system about a group. */
interface GroupReads {
  /** Whether the system has a process group of this number at all; one it has may hold only exited processes. */
  isKnown(pgid: number): boolean;
}

/** Asks the system with a signal that is none. An answer that says nothing of the group is thrown as it came. */
function isGroupKnown(pgid: number): boolean {
  let refusal: unknown;
  let presence: GroupPresence | undefined = "known";
  try {
    process.kill(-pgid, 0);
  } catch (error: unknown) {
    refusal = error;
    presence = groupPresenceOf(errorCode(error) ?? "");
  }
  if (presence === undefined) {
    throw refusal;
  }
  return presence === "known";
}

const HOST_READS: GroupReads = { isKnown: isGroupKnown };

/** What `reads` says of the group. Answered as a promise for the callers that await it; nothing is waited on. */
function groupStateFrom(pgid: number, reads: GroupReads): Promise<GroupState> {
  try {
    if (reads.isKnown(pgid)) {
      return Promise.resolve("known");
    }
    return Promise.resolve("gone");
  } catch (error: unknown) {
    return Promise.reject(error);
  }
}

function groupStateOf(pgid: number): Promise<GroupState> {
  return groupStateFrom(pgid, HOST_READS);
}

/**
 * The system's reads for one pass over many groups. Each group is asked of the system itself, when it is asked
 * about: there is nothing read once to share between them.
 */
function groupReadsOfOnePass(): GroupReads {
  return HOST_READS;
}

/**
 * Whether a process of the group is seen running, among this user's own processes as the host reads them now. `true`
 * is evidence that the group has not ended. `false` is evidence of nothing: a member may be another user's, may not
 * have been readable, or may have exited and wait to be reaped, which only the system's own answer tells from a
 * group that is gone (`groupStateOf`).
 */
function isMemberSeenRunning(facts: ProcessFacts, pgid: number): boolean {
  const mine = facts.ofUser();
  if (mine.kind !== "known") {
    return false;
  }
  return mine.value.some((pid: number): boolean => {
    const fact = facts.fact(pid);
    return fact.kind === "known" && fact.value.group === pgid;
  });
}

export type { GroupReads, GroupState };
export { groupReadsOfOnePass, groupStateFrom, groupStateOf, isMemberSeenRunning };
