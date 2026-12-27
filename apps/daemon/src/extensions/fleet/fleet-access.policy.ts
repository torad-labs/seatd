import type { ClientPrincipal, Principal } from "#kernel/principal.ts";

const FLEET_VERB_ACCESS = {
  callers: "everyone",
  attach: "never",
  mode: "shared-service",
  targetRelations: ["self", "owned-child", "granted"],
} as const;

const MANAGED_VERB_ACCESS = {
  callers: "everyone",
  attach: "never",
  mode: "exclusive",
  targetRelations: ["owned-child", "granted"],
} as const;

function isManager(caller: Principal): caller is ClientPrincipal {
  return caller.kind === "host" || caller.kind === "role";
}

function workerAction(request: { readonly action: string }): boolean {
  return (
    request.action === "work" ||
    request.action === "block" ||
    request.action === "report" ||
    request.action === "fail"
  );
}

export { FLEET_VERB_ACCESS, isManager, MANAGED_VERB_ACCESS, workerAction };
