import type { Expr } from "./expr.policy.ts";

function qualifyStringOrListOp(expression: Expr, local: (key: string) => string): Expr | undefined {
  switch (expression.op) {
    case "slice":
      return {
        ...expression,
        target: qualifyExpr(expression.target, local),
        ...(expression.start !== undefined && { start: qualifyExpr(expression.start, local) }),
        ...(expression.end !== undefined && { end: qualifyExpr(expression.end, local) }),
      };
    case "split":
      return {
        ...expression,
        target: qualifyExpr(expression.target, local),
        separator: qualifyExpr(expression.separator, local),
        ...(expression.limit !== undefined && { limit: qualifyExpr(expression.limit, local) }),
      };
    case "join":
      return {
        ...expression,
        list: qualifyExpr(expression.list, local),
        ...(expression.separator !== undefined && { separator: qualifyExpr(expression.separator, local) }),
      };
    case "startsWith":
    case "endsWith":
      return {
        ...expression,
        target: qualifyExpr(expression.target, local),
        search: qualifyExpr(expression.search, local),
        ...(expression.position !== undefined && { position: qualifyExpr(expression.position, local) }),
      };
    case "replace":
      return {
        ...expression,
        target: qualifyExpr(expression.target, local),
        search: qualifyExpr(expression.search, local),
        replacement: qualifyExpr(expression.replacement, local),
      };
    default:
      return undefined;
  }
}

function qualifyCompound(expression: Expr, local: (key: string) => string): Expr {
  const stringOrList = qualifyStringOrListOp(expression, local);
  if (stringOrList !== undefined) {
    return stringOrList;
  }
  switch (expression.op) {
    case "get": {
      let key: string | Expr = expression.key;
      if (typeof key !== "string") {
        key = qualifyExpr(key, local);
      }
      return { op: "get", target: qualifyExpr(expression.target, local), key };
    }
    case "append":
    case "includes":
      return {
        ...expression,
        list: qualifyExpr(expression.list, local),
        value: qualifyExpr(expression.value, local),
      };
    case "every":
    case "some":
    case "filter":
      return {
        ...expression,
        list: qualifyExpr(expression.list, local),
        predicate: qualifyExpr(expression.predicate, local),
      };
    case "map":
      return {
        ...expression,
        list: qualifyExpr(expression.list, local),
        mapper: qualifyExpr(expression.mapper, local),
      };
    case "object": {
      const fields: Record<string, Expr> = {};
      for (const [key, entry] of Object.entries(expression.fields)) {
        fields[key] = qualifyExpr(entry, local);
      }
      return { op: "object", fields };
    }
    case "merge":
      return { op: "merge", objects: expression.objects.map((part) => qualifyExpr(part, local)) };
    case "entry":
      return {
        op: "entry",
        key: qualifyExpr(expression.key, local),
        value: qualifyExpr(expression.value, local),
      };
    case "array":
      return { op: "array", elements: expression.elements.map((entry) => qualifyExpr(entry, local)) };
    case "spread":
      return { op: "spread", lists: expression.lists.map((listExpr) => qualifyExpr(listExpr, local)) };
    default:
      return expression;
  }
}

function qualifyExpr(expression: Expr, local: (key: string) => string): Expr {
  switch (expression.op) {
    case "state": {
      const [head, ...rest] = expression.path;
      if (head === undefined) {
        return expression;
      }
      return { op: "state", path: [local(head), ...rest] };
    }
    case "lit":
    case "event":
    case "var":
      return expression;
    case "not":
      return { ...expression, arg: qualifyExpr(expression.arg, local) };
    case "trim":
    case "integer":
    case "json":
    case "len":
      return { ...expression, target: qualifyExpr(expression.target, local) };
    case "if":
      return {
        op: "if",
        cond: qualifyExpr(expression.cond, local),
        whenTrue: qualifyExpr(expression.whenTrue, local),
        whenFalse: qualifyExpr(expression.whenFalse, local),
      };
    case "and":
    case "or":
      return { ...expression, args: expression.args.map((arg) => qualifyExpr(arg, local)) };
    case "add":
    case "sub":
    case "mul":
    case "div":
    case "mod":
    case "eq":
    case "neq":
    case "gt":
    case "gte":
    case "lt":
    case "lte":
    case "concat":
    case "coalesce":
      return {
        ...expression,
        left: qualifyExpr(expression.left, local),
        right: qualifyExpr(expression.right, local),
      };
    default:
      return qualifyCompound(expression, local);
  }
}

export { qualifyExpr };
