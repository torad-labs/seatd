import { compareKey } from "./field-schema.policy.ts";
import type { CheckObjective, Contract, Effect, Fields, Route } from "./program.types.ts";
import { isProofEvent } from "./proof-events.policy.ts";
import { named, reservedAction } from "./requirements.policy.ts";
import { isRecord, json } from "./schema.policy.ts";
import { matchesShape, sameShape } from "./schema-match.policy.ts";

const maximum = 64;

function governed(objective: CheckObjective): boolean {
  return objective.policy !== undefined || objective.policies !== undefined || objective.routes !== undefined;
}

function compatible(left: Effect, right: Effect): boolean {
  if (
    !sameShape(left.input, right.input) ||
    JSON.stringify(left.retry ?? null) !== JSON.stringify(right.retry ?? null) ||
    (left.onProviderLost ?? null) !== (right.onProviderLost ?? null)
  ) {
    return false;
  }
  const outcomes = Object.entries(left.outcomes);
  return (
    outcomes.length === Object.keys(right.outcomes).length &&
    outcomes.every(([event, shape]) => {
      const target = right.outcomes[event];
      return target !== undefined && sameShape(shape, target);
    })
  );
}

function redirectable(goal: CheckObjective, action: string): Effect {
  const { contract } = goal;
  const effect = contract?.effects[action];
  if (
    !(contract && effect && Object.hasOwn(contract.effects, action)) ||
    Object.keys(effect.outcomes).some((event) => isProofEvent(contract, event)) ||
    contract.requiredReceipts?.some((receipt) => receipt.action === action) ||
    goal.duties?.some((duty) => duty.action === action) ||
    !named(action) ||
    reservedAction(action)
  ) {
    throw new Error("Only declared non-proof requests may be redirected");
  }
  return effect;
}

function validateRoute(goal: CheckObjective, route: Route): void {
  const { action } = route;
  const forbid: unknown = route.forbid;
  const declared =
    action === goal.action ||
    Object.hasOwn(goal.contract?.effects ?? {}, action) ||
    goal.duties?.some((duty) => duty.action === action);
  if (
    !(declared && named(action)) ||
    reservedAction(action) ||
    !isRecord(route) ||
    Object.keys(route).some(
      (key) => !["action", "redirect", "intercept", "forbid", "refusal"].includes(key),
    ) ||
    (route.redirect !== undefined && route.intercept !== undefined) ||
    (forbid !== undefined && forbid !== true)
  ) {
    throw new Error("Invalid or undeclared action route");
  }
}

function canonicalRoute({ action, redirect, intercept, forbid, refusal }: Route): Route {
  const target = redirect ?? intercept;
  return {
    action,
    ...(target !== undefined && { redirect: target }),
    ...(forbid === true && { forbid }),
    ...(refusal !== undefined && { refusal }),
  };
}

/** Routes as every plan pins them, whatever order and form their author wrote them in. */
function canonicalRoutes(routes: readonly Route[]): Route[] {
  return routes.map(canonicalRoute).toSorted((a, b) => compareKey(JSON.stringify(a), JSON.stringify(b)));
}

function checkRoute(goal: CheckObjective, route: Route): void {
  validateRoute(goal, route);
  const { action, refusal, forbid } = route;
  if (forbid && goal.duties?.some((duty) => duty.action === action)) {
    throw new Error(`${action}: forbidden settlement duty cannot complete`);
  }
  const redirect = route.redirect ?? route.intercept;
  if (refusal !== undefined && (!named(refusal) || forbid !== true)) {
    throw new Error(`${action}: refusal requires a named event and forbid`);
  }
  if (redirect === undefined) {
    if (forbid !== true) {
      throw new Error("Expected a redirect or prohibition");
    }
    return;
  }
  if (!compatible(redirectable(goal, action), redirectable(goal, redirect))) {
    throw new Error("Incompatible redirect input or outcomes");
  }
}

/** Follow the full chain even behind a veto so a dormant cycle cannot be admitted. */
function routeAction(objective: CheckObjective, action: string): string | undefined {
  const routes = objective.routes ?? [];
  const visited = new Set<string>();
  let current = action;
  let forbidden = false;
  while (!visited.has(current)) {
    const proposed = current;
    visited.add(proposed);
    const matches = routes.filter((route) => route.action === proposed);
    forbidden ||= matches.some((route) => route.forbid);
    const redirects = matches.filter((route) => (route.redirect ?? route.intercept) !== undefined);
    if (redirects.length > 1) {
      throw new Error("Ambiguous action redirect");
    }
    const next = redirects[0]?.redirect ?? redirects[0]?.intercept;
    if (next === undefined) {
      if (forbidden) {
        return undefined;
      }
      return current;
    }
    current = next;
  }
  throw new Error("Cyclic action redirect");
}

function refusalEvent(objective: CheckObjective, proposed: string): string | undefined {
  const routes = objective.routes ?? [];
  const events = new Set<string>();
  let current: string | undefined = proposed;
  const visited = new Set<string>();
  while (current !== undefined && !visited.has(current)) {
    const action: string = current;
    visited.add(action);
    const matches: Route[] = routes.filter((route) => route.action === action);
    for (const route of matches) {
      if (route.forbid && route.refusal !== undefined) {
        events.add(route.refusal);
      }
    }
    const redirect: Route | undefined = matches.find(
      (route) => route.redirect !== undefined || route.intercept !== undefined,
    );
    current = redirect?.redirect ?? redirect?.intercept;
  }
  if (events.size > 1) {
    throw new Error(`${proposed}: ambiguous contracted refusal`);
  }
  const [event] = events;
  return event;
}

/** The veto has no application receipt. Only project declared, host-known fields. */
function refusalFor(
  objective: CheckObjective,
  proposed: string,
): { event: string; payload: Fields } | undefined {
  const event = refusalEvent(objective, proposed);
  if (event === undefined) {
    return;
  }
  const { contract } = objective;
  const shape = contract?.effects[proposed]?.outcomes[event];
  if (
    !(contract && shape) ||
    isProofEvent(contract, event) ||
    contract.requiredReceipts?.some((receipt) => receipt.action === proposed && receipt.outcome === event) ||
    objective.duties?.some((duty) => duty.action === proposed) ||
    objective.extension?.ports.some((port) => port.id === proposed)
  ) {
    throw new Error(`${proposed}: invalid contracted refusal ${event}`);
  }
  const available = { action: proposed, reason: "forbidden", status: "refused" };
  const payload = Object.fromEntries(Object.entries(available).filter(([key]) => Object.hasOwn(shape, key)));
  if (!matchesShape(shape, payload, contract.schemas)) {
    throw new Error(`${proposed}: unsupported refusal payload ${event}`);
  }
  return { event, payload };
}

function routesFor(goal: CheckObjective, routes: readonly Route[]): Route[] {
  if (!Array.isArray(routes) || routes.length > maximum || !json(routes, new Set())) {
    throw new Error("Expected bounded action routes");
  }
  for (const route of routes) {
    checkRoute(goal, route);
  }
  const pinned = canonicalRoutes(routes);
  for (const { action } of pinned) {
    const objective = { ...goal, routes: pinned };
    routeAction(objective, action);
    refusalFor(objective, action);
  }
  return pinned;
}

/** Redirect targets are binding aliases, not additional events or author-selectable effects. */
function authorContract(contract: Contract, routes: readonly Route[]): Contract {
  if (routes.length === 0) {
    return contract;
  }
  const aliases = new Set(routes.map((route) => route.redirect ?? route.intercept));
  const entries = Object.entries(contract.effects).filter(([action]) => !aliases.has(action));
  return { ...contract, effects: Object.fromEntries(entries) };
}

export { authorContract, canonicalRoutes, governed, refusalFor, routeAction, routesFor };
