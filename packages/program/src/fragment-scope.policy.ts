import type { Expr } from "./expr.policy.ts";
import type { CleanupIntent, Controller, ControllerIntent, Exit, Reducer } from "./program-intents.types.ts";

interface ScopeFns {
  identity(key: unknown): string;
  local(key: string): string;
}

interface RuleScopeFns extends ScopeFns {
  qualify(key: string): string;
}

interface ReducerScopeFns {
  qualify(key: string): string;
  local(key: string): string;
}

function qualifyCompound(expression: Expr, local: (key: string) => string): Expr {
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
        op: expression.op,
        list: qualifyExpr(expression.list, local),
        value: qualifyExpr(expression.value, local),
      };
    case "every":
    case "some":
      return {
        op: expression.op,
        list: qualifyExpr(expression.list, local),
        binding: expression.binding,
        predicate: qualifyExpr(expression.predicate, local),
      };
    case "object": {
      const fields: Record<string, Expr> = {};
      for (const [key, entry] of Object.entries(expression.fields)) {
        fields[key] = qualifyExpr(entry, local);
      }
      return { op: "object", fields };
    }
    case "array":
      return { op: "array", elements: expression.elements.map((entry) => qualifyExpr(entry, local)) };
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
    case "len":
      return { op: expression.op, target: qualifyExpr(expression.target, local) };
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
    case "eq":
    case "neq":
    case "gt":
    case "gte":
    case "lt":
    case "lte":
    case "concat":
      return {
        op: expression.op,
        left: qualifyExpr(expression.left, local),
        right: qualifyExpr(expression.right, local),
      };
    default:
      return qualifyCompound(expression, local);
  }
}

function scopedRecord<V>(
  record: Readonly<Record<string, V>> | undefined,
  transform: (key: string, value: V) => readonly [string, V],
): Readonly<Record<string, V>> | undefined {
  if (record === undefined) {
    return undefined;
  }
  const out: Record<string, V> = {};
  for (const [key, value] of Object.entries(record).toSorted(([a], [b]) => a.localeCompare(b))) {
    const [nextKey, nextValue] = transform(key, value);
    out[nextKey] = nextValue;
  }
  return out;
}

function scopedOnExit(
  actions: readonly CleanupIntent[] | undefined,
  options: ScopeFns,
): readonly CleanupIntent[] | undefined {
  if (actions === undefined) {
    return undefined;
  }
  return actions.map((action) => {
    const reads = scopedRecord(action.reads, (field, key) => [options.identity(field), options.local(key)]);
    const payload = scopedRecord(action.payload, (field, expression) => [
      options.identity(field),
      qualifyExpr(expression, (key) => options.local(key)),
    ]);
    return {
      action: action.action,
      ...(action.cap !== undefined && { cap: action.cap }),
      ...(reads !== undefined && { reads }),
      ...(payload !== undefined && { payload }),
    };
  });
}

function scopedExit(exit: Exit, options: ScopeFns): Exit {
  if (exit.kind === "stop") {
    if (exit.evidence === undefined) {
      return exit;
    }
    return { ...exit, evidence: qualifyExpr(exit.evidence, (key) => options.local(key)) };
  }
  if (exit.kind === "awakeable") {
    const onExit = scopedOnExit(exit.onExit, options);
    return {
      ...exit,
      onExpire: scopedExit(exit.onExpire, options),
      ...(onExit !== undefined && { onExit }),
    };
  }
  const reads = scopedRecord(exit.reads, (field, key) => [options.identity(field), options.local(key)]);
  const payload = scopedRecord(exit.payload, (field, expression) => [
    options.identity(field),
    qualifyExpr(expression, (key) => options.local(key)),
  ]);
  const onExit = scopedOnExit(exit.onExit, options);
  if (exit.kind === "emit" || exit.kind === "attach") {
    return {
      ...exit,
      ...(reads !== undefined && { reads }),
      ...(payload !== undefined && { payload }),
      ...(onExit !== undefined && { onExit }),
    };
  }
  return {
    ...exit,
    reads: reads ?? {},
    ...(exit.reply && {
      reply: {
        ...exit.reply,
        wake: { ...exit.reply.wake, onExpire: scopedExit(exit.reply.wake.onExpire, options) },
      },
    }),
    ...(payload !== undefined && { payload }),
    ...(onExit !== undefined && { onExit }),
  };
}

function scopedBranchIntent(
  intent: Exit | Extract<ControllerIntent, { kind: "choose" }>,
  options: ScopeFns,
): Exit | Extract<ControllerIntent, { kind: "choose" }> {
  if (intent.kind !== "choose") {
    return scopedExit(intent, options);
  }
  if ("options" in intent) {
    const scopedOptions: Record<string, Exit> = {};
    for (const [optKey, optExit] of Object.entries(intent.options).toSorted(([a], [b]) =>
      a.localeCompare(b),
    )) {
      scopedOptions[optKey] = scopedExit(optExit, options);
    }
    return { ...intent, context: intent.context.map((key) => options.local(key)), options: scopedOptions };
  }
  return {
    ...intent,
    field: options.local(intent.field),
    yes: scopedExit(intent.yes, options),
    no: scopedExit(intent.no, options),
  };
}

function scopedController(rule: Controller, options: RuleScopeFns): Controller {
  const { intent } = rule;
  let nextIntent: ControllerIntent;
  if (intent.kind === "match") {
    nextIntent = {
      kind: "match",
      branches: intent.branches.map((branch) => ({
        ...(branch.guard !== undefined && {
          guard: qualifyExpr(branch.guard, (key) => options.local(key)),
        }),
        intent: scopedBranchIntent(branch.intent, options),
      })),
    };
  } else {
    nextIntent = scopedBranchIntent(intent, options);
  }
  return {
    ...rule,
    id: options.qualify(rule.id),
    ...(rule.reads && { reads: rule.reads.map((key) => options.local(key)) }),
    intent: nextIntent,
  };
}

function scopedReducer(reducer: Reducer, options: ReducerScopeFns): Reducer {
  const patch = scopedRecord(reducer.patch, (key, field) => [options.local(key), field]) ?? {};
  const compute = scopedRecord(reducer.compute, (key, expression) => [
    options.local(key),
    qualifyExpr(expression, (stateKey) => options.local(stateKey)),
  ]);
  return {
    ...reducer,
    id: options.qualify(reducer.id),
    patch,
    ...(compute !== undefined && { compute }),
  };
}

function positioned<T extends Controller | Reducer>(declaration: T, build: () => T): T {
  try {
    return build();
  } catch (error) {
    const marker = Object.entries(declaration).find(([key]) => key.startsWith("__source_"))?.[1];
    if (typeof marker !== "string" || !(error instanceof Error)) {
      throw error;
    }
    throw new Error(`${marker}: ${error.message}`, { cause: error });
  }
}

function terminates(intent: ControllerIntent): boolean {
  switch (intent.kind) {
    case "stop":
      return true;
    case "match":
      return intent.branches.some((branch) => terminates(branch.intent));
    case "choose":
      if ("options" in intent) {
        return Object.values(intent.options).some(terminates);
      }
      return terminates(intent.yes) || terminates(intent.no);
    case "awakeable":
      return terminates(intent.onExpire);
    case "request":
      return intent.reply !== undefined && terminates(intent.reply.wake);
    default:
      return false;
  }
}

export { positioned, scopedController, scopedReducer, terminates };
