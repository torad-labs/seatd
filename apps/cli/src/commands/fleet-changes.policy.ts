import type { FleetTask } from "@seatd/protocol/fleet";
import type { JsonObject } from "@seatd/protocol/json-value.types";
import { isCommitArtifact } from "../cli/fleet-command.policy.ts";

interface Assignment extends JsonObject {
  readonly id: string;
  readonly attempt: number;
  readonly state: string;
  readonly seat: string;
  readonly artifact: string | null;
  readonly checkedCommit?: string;
}

interface Group extends JsonObject {
  readonly commit: string;
  readonly repos: readonly string[];
  readonly tasks: Assignment[];
}

type Omission = Assignment & { readonly reason: string };

function reportedWork(tasks: readonly FleetTask[]): Assignment[] {
  return tasks
    .filter((task) => task.state === "reported" || task.state === "verified")
    .map(({ id, attempt, state, seat, artifact, check }) => ({
      id,
      attempt,
      state,
      seat,
      artifact: artifact ?? null,
      ...(check !== undefined && { checkedCommit: check.commit }),
    }));
}

function prefixOf(task: Assignment): string {
  return (task.checkedCommit ?? task.artifact ?? "").toLowerCase();
}

function prefixesOf(tasks: readonly Assignment[]): string[] {
  return [...new Set(tasks.map(prefixOf).filter(isCommitArtifact))];
}

function resolveCommit(task: Assignment, ids: readonly string[]): { commit: string } | { reason: string } {
  if (task.artifact === null) {
    return { reason: "no reported artifact" };
  }
  const prefix = prefixOf(task);
  if (!isCommitArtifact(prefix)) {
    return { reason: "not a Git commit ID" };
  }
  const [commit, other] = ids.filter((id) => id.startsWith(prefix));
  if (commit === undefined) {
    return { reason: "missing local object" };
  }
  if (other !== undefined) {
    return { reason: "ambiguous Git object ID" };
  }
  return { commit };
}

// Resolve against the union, not the first repository to match. Copies of the same
// object count once. A saved check pins its full ID even if a prefix later collides.
function groupChanges(
  tasks: readonly Assignment[],
  objects: ReadonlyMap<string, readonly string[]>,
): { groups: Group[]; omitted: Omission[] } {
  const groups = new Map<string, Group>();
  const omitted: Omission[] = [];
  const ids = [...objects.keys()];
  for (const task of tasks) {
    const match = resolveCommit(task, ids);
    if ("reason" in match) {
      omitted.push({ ...task, ...match });
    } else {
      const { commit } = match;
      const group: Group = groups.get(commit) ?? { commit, repos: objects.get(commit) ?? [], tasks: [] };
      group.tasks.push(task);
      groups.set(commit, group);
    }
  }
  return { groups: [...groups.values()], omitted };
}

export { groupChanges, prefixesOf, reportedWork };
