import type { ContainmentMembership } from "@seatd/host/containment-membership.port";
import type { ProcessFacts } from "@seatd/host/process-facts.port";
import type { ScopeLeader, ScopeUsage, ScopeUse } from "#features/usage/scope-usage.port.ts";
import { err, ok, type Result } from "#kernel/result.ts";
import { summedUseOf } from "./summed-use.ts";

/*
 * ScopeUsage for session containment (.dev/plans/macos-support, milestone 10): the scope's members as the activity
 * scan reads them, each one's use summed. No cap is held, so none is reported.
 */

/** A seat's members, read for its use: more than one seat holds, within a look's time on a loaded host. */
const MEMBER_PROCESSES = 4096;
const MEMBER_MS = 1000;

/** What session usage reads: the host's processes, and who is in a scope by session membership. */
interface SessionUsageDeps {
  readonly facts: ProcessFacts;
  readonly membership: ContainmentMembership;
}

function useOf(deps: SessionUsageDeps, leader: ScopeLeader): Result<ScopeUse, string> {
  const members = deps.membership.members(
    { id: leader.scope, leader: leader.pid },
    { processes: MEMBER_PROCESSES, until: Date.now() + MEMBER_MS },
  );
  if (members.kind !== "known") {
    return err(`the processes of ${leader.scope} could not be read: ${JSON.stringify(members)}`);
  }
  return ok({ ...summedUseOf(deps.facts, members.value.pids), memoryHigh: undefined, memoryMax: undefined });
}

/** What a seat's scope uses, summed over the processes in it now. */
function createSessionScopeUsage(deps: SessionUsageDeps): ScopeUsage {
  return {
    accounting: "summed",
    read: (leader: ScopeLeader): Promise<Result<ScopeUse, string>> => Promise.resolve(useOf(deps, leader)),
  };
}

export type { SessionUsageDeps };
export { createSessionScopeUsage };
