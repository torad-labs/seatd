import { routesFor } from "./authority.policy.ts";
import type { CheckObjective, Contract, Source } from "./program.types.ts";
import { ordered } from "./requirements.policy.ts";

function pinRoutes(source: Source, objective: CheckObjective, contract: Contract): CheckObjective {
  const ids = new Set([...source.rules, ...source.reducers].map((rule) => rule.id));
  let pinned: CheckObjective = { ...ordered(objective, ids), contract };
  if (objective.routes !== undefined || source.routes !== undefined) {
    const routes = objective.routes ?? [];
    for (const route of source.routes ?? []) {
      const target = route.redirect ?? route.intercept;
      if (
        target !== undefined &&
        !routes.some(
          (candidate) =>
            candidate.action === route.action && (candidate.redirect ?? candidate.intercept) === target,
        )
      ) {
        throw new Error(`${route.action}: caller objective omits declared redirect to ${target}`);
      }
      if (
        route.forbid &&
        !routes.some(
          (candidate) =>
            candidate.action === route.action && candidate.forbid && candidate.refusal === route.refusal,
        )
      ) {
        throw new Error(`${route.action}: caller objective omits declared prohibition`);
      }
    }
    pinned = { ...pinned, routes: routesFor({ ...objective, contract }, routes) };
  }
  return pinned;
}

type Purpose = "admission" | "historical-prefix";

export { pinRoutes };
