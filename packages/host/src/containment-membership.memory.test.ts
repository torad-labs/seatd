import type {
  ContainmentWorld,
  NestedContainments,
  StrayContainment,
  WorldContainment,
  WorldLaunch,
} from "./containment-membership.contract.ts";
import { containmentMembershipContract } from "./containment-membership.contract.ts";
import { createContainmentMembershipMemory } from "./containment-membership.memory.ts";

/** The pid the memory world's first process gets, and one no process gets. */
const FIRST_PID = 2000;
const NO_SUCH_PID = 999_999;

/** A scripted world over the memory table: a containment is an id and the pids placed in it. */
function memoryWorld(): ContainmentWorld {
  const membership = createContainmentMembershipMemory();
  const pids = { last: FIRST_PID };
  let nextId = 0;
  const pid = (): number => {
    pids.last += 1;
    return pids.last;
  };
  return {
    membership,
    contain: (id?: string): Promise<WorldContainment> => {
      nextId += 1;
      const made = { id: id ?? `containment-${nextId}`, leader: pid(), child: pid() };
      membership.place(made.id, [made.leader, made.child]);
      return Promise.resolve({
        ...made,
        end: (): Promise<void> => {
          membership.end(made.id);
          return Promise.resolve();
        },
      });
    },
    // The memory table places a launched process as it starts: a launch with no wrapper.
    launch: (): Promise<WorldLaunch> => {
      nextId += 1;
      const launched = { id: `launched-${nextId}`, pid: pid() };
      membership.place(launched.id, [launched.pid]);
      return Promise.resolve({
        ...launched,
        hasWrapper: false,
        end: (): Promise<void> => {
          membership.end(launched.id);
          return Promise.resolve();
        },
      });
    },
    // The memory table keeps its grouping, as a cgroup does: whatever a member starts stays in it however it strays.
    stray: (): Promise<StrayContainment> => {
      nextId += 1;
      const made = { id: `strayed-${nextId}`, leader: pid(), stray: pid() };
      membership.place(made.id, [made.leader, made.stray]);
      return Promise.resolve(made);
    },
    nest: (): Promise<NestedContainments> => {
      nextId += 1;
      const outer = { id: `outer-${nextId}`, leader: pid() };
      const inner = { id: `inner-${nextId}`, pid: pid() };
      membership.place(outer.id, [outer.leader]);
      membership.place(inner.id, [inner.pid]);
      return Promise.resolve({ outer, inner });
    },
    outsider: (): Promise<number> => Promise.resolve(pid()),
    absentPid: (): number => NO_SUCH_PID,
    end: (): Promise<void> => Promise.resolve(),
  };
}

containmentMembershipContract("the memory table", memoryWorld);
