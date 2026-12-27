import type { Expr } from "./expr.policy.ts";

/** Guards in v2 consume booleans. Coerce only at the boundary; payloads keep the chosen operand. */
function condition(value: Expr): Expr {
  switch (value.op) {
    case "and":
    case "or":
      return { op: value.op, args: value.args.map(condition) };
    case "not":
    case "eq":
    case "neq":
    case "lt":
    case "lte":
    case "gt":
    case "gte":
    case "includes":
    case "integer":
    case "some":
    case "every":
      return value;
    default:
      return { op: "not", arg: { op: "not", truthy: true, arg: value } };
  }
}

export { condition };
