import type {
  ContainmentKey,
  ContainmentMembership,
  MemberBudget,
  Members,
  Membership,
} from "./containment-membership.port.ts";
import type { Read } from "./process-facts.port.ts";

interface Held {
  readonly mark: string;
  readonly pids: ReadonlySet<number>;
}

/** A scripted containment table: a real ContainmentMembership whose containments a test makes, fills and ends. */
export interface ContainmentMembershipMemory extends ContainmentMembership {
  /** Makes containment `id` hold exactly these processes, making it first when there is none of that id. */
  place(id: string, pids: readonly number[]): void;
  /** Ends containment `id`; one made again under the same id is another containment, with another mark. */
  end(id: string): void;
}

export function createContainmentMembershipMemory(
  options: { readonly canLeave?: boolean; now?(): number } = {},
): ContainmentMembershipMemory {
  const table = new Map<string, Held>();
  const now = options.now ?? Date.now;
  let made = 0;
  return {
    canLeave: options.canLeave ?? false,
    members: ({ id, leader }: ContainmentKey, budget: MemberBudget): Read<Members> => {
      const containment = table.get(id);
      if (containment === undefined || !containment.pids.has(leader)) {
        return { kind: "unreadable", reason: `the leader ${leader} is not in ${id}` };
      }
      if (containment.pids.size > budget.processes || now() > budget.until) {
        return { kind: "unreadable", reason: `${id} holds more than its budget can read` };
      }
      const pids = [...containment.pids].sort((left, right) => left - right);
      return { kind: "known", value: { mark: containment.mark, pids } };
    },
    membership: ({ id, leader }: ContainmentKey, pid: number): Exclude<Membership, "entering"> => {
      const containment = table.get(id);
      if (pid === leader && containment?.pids.has(leader) !== true) {
        return "outside";
      }
      if (containment === undefined || !containment.pids.has(leader)) {
        return "unknown";
      }
      if (containment.pids.has(pid)) {
        return "inside";
      }
      return "outside";
    },
    place: (id: string, pids: readonly number[]): void => {
      let mark = table.get(id)?.mark;
      if (mark === undefined) {
        made += 1;
        mark = `memory-${made}`;
      }
      table.set(id, { mark, pids: new Set(pids) });
    },
    end: (id: string): void => {
      table.delete(id);
    },
  };
}
