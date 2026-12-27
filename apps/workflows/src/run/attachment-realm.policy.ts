import type { CheckObjective, ReactionPlan } from "@seatd/program/reactions";

type Policy = NonNullable<CheckObjective["realmPolicy"]>;
type Grant = Policy["grants"][number];

function covers(held: Grant, requested: Grant): boolean {
  if (
    held.target !== requested.target ||
    (held.partition !== undefined && held.partition !== requested.partition)
  ) {
    return false;
  }
  return (
    held.mode === requested.mode ||
    requested.mode === "observe" ||
    held.mode === "admin" ||
    (held.mode === "exclusive" && requested.mode !== "admin")
  );
}

function requireSubset(request: Policy | undefined, ceiling: Policy | undefined, port: string): void {
  for (const grant of request?.grants ?? []) {
    if (grant.target === "*" || !ceiling?.grants.some((held) => covers(held, grant))) {
      const detail = {
        heldRealm: port,
        target: grant.target,
        requiredMode: grant.mode,
        howToGrant: "Grant the target and mode at the parent port and deployment, or narrow the child.",
      };
      throw new Error(JSON.stringify({ denial: "realmDenied", realmRefusal: detail }));
    }
  }
}

// A member may only ask for a subset of the verified objective. For an attachment
// the enclosing objective and the chosen port are independent additional ceilings.
function checkMemberGrants(plan: ReactionPlan): void {
  const limit = plan.objective.realmPolicy;
  requireSubset(plan.endpoint?.template.realmPolicy, limit, "endpoint");
  for (const cap of plan.caps ?? []) {
    if (cap.kind !== "daemon-stream") {
      requireSubset(cap.endpoint?.template.realmPolicy, limit, cap.id);
    }
  }
}

function checkChildGrants(
  parent: CheckObjective,
  port: { readonly id: string; readonly realmPolicy?: Policy },
  plan: ReactionPlan,
): void {
  requireSubset(plan.objective.realmPolicy, parent.realmPolicy, port.id);
  requireSubset(plan.objective.realmPolicy, port.realmPolicy, port.id);
  checkMemberGrants(plan);
}

export { checkChildGrants, checkMemberGrants };
