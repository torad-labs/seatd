import type { WorkflowPlan } from "./plan.types.ts";
import { reject } from "./schema.policy.ts";
import { at } from "./structure.policy.ts";

interface Arm {
  readonly member: string;
  readonly join: string;
}

/**
 * Give each node one lexical branch. A counted jump cannot re-enter an enclosing fork and
 * thereby reset its own budget. Once ordinary cycles are ruled out, checking both destinations
 * of every jump proves that every arm delivers exactly its declared member, including on recovery.
 */
function scopes(plan: WorkflowPlan): void {
  const owners = new Map<string, Arm | undefined>();
  const completed = new Set<Arm>();
  function inspectArm(target: string, branch: Arm, trace: readonly string[]): void {
    visit(target, branch, trace);
    if (!completed.has(branch)) {
      reject("member", `No path supplies ${branch.member}`, [...trace, target]);
    }
  }
  function enter(id: string, arm: Arm | undefined, trace: readonly string[], via?: string): boolean {
    const node = at(plan, id);

    if (node.kind === "join" && via === undefined) {
      reject("join", "Join reached outside its fork", trace);
    }
    if (owners.has(id)) {
      if (via !== undefined || owners.get(id) !== arm) {
        reject("scope", "A step belongs to two concurrent scopes", trace);
      }
      return false;
    }
    owners.set(id, arm);
    return true;
  }
  function visit(id: string, arm: Arm | undefined, prefix: readonly string[], via?: string): void {
    const trace = [...prefix, id];
    if (!enter(id, arm, trace, via)) {
      return;
    }
    const node = at(plan, id);
    if (arm !== undefined && node.kind === "end") {
      reject("member", `Branch can omit ${arm.member}`, trace);
    }
    if (node.kind === "fork") {
      for (const edge of node.edges) {
        inspectArm(edge.target, { member: edge.outcome, join: node.join }, trace);
      }
      visit(node.join, arm, trace, id);
      return;
    }
    for (const edge of node.edges) {
      exit(edge.target, arm, trace);
      if (edge.exhausted !== undefined) {
        exit(edge.exhausted, arm, trace);
      }
    }
  }
  function exit(target: string, arm: Arm | undefined, trace: readonly string[]): void {
    if (arm !== undefined && at(plan, target).kind !== "abort") {
      const member = arm.member === trace.at(-1);
      if (member !== (target === arm.join)) {
        reject("member", `Only ${arm.member} may complete this arm`, [...trace, target]);
      }
      if (member) {
        completed.add(arm);
        return;
      }
    }
    visit(target, arm, trace);
  }
  visit(plan.start, undefined, []);
  for (const id of Object.keys(plan.nodes)) {
    if (!owners.has(id)) {
      reject("unreachable", "Disconnected step", [id]);
    }
  }
}

export { scopes };
