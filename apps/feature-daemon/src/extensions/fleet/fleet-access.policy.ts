import type { ClientPrincipal, Principal } from "#kernel/principal.ts";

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

export { isManager, workerAction };
