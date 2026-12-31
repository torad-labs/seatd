import ts from "typescript";
import type { Expr } from "./expr.policy.ts";
import type { Environment, Helper } from "./helper-scope.adapter.ts";
import { condition } from "./lower-condition.adapter.ts";

interface CollectionReader {
  read(node: ts.Expression, env: Environment): Expr;
  fail(node: ts.Node, message?: string): never;
}

interface CollectionDriver {
  readonly env: Environment;
  readonly reader: CollectionReader;
  bindPattern(pattern: ts.BindingName, value: Expr, options: { env: Environment }): void;
  lowerBody(fn: Helper, env: Environment): Expr;
}

function optionalProp(isOptional: boolean): { readonly optional?: true } {
  if (isOptional) {
    return { optional: true };
  }
  return {};
}

function lowerCallbackMethod(
  op: "every" | "some" | "filter" | "map",
  list: Expr,
  options: {
    readonly callbackArg: ts.Expression;
    readonly isOptional: boolean;
    readonly driver: CollectionDriver;
  },
): Expr {
  const { callbackArg, isOptional, driver } = options;
  const { env, reader } = driver;
  if (
    !ts.isArrowFunction(callbackArg) ||
    (callbackArg.modifiers?.length ?? 0) > 0 ||
    callbackArg.parameters.length === 0 ||
    callbackArg.parameters.length > 2
  ) {
    return reader.fail(callbackArg, "expected pure callback arrow (element, index?) => ...");
  }
  const [parameter, indexParameter] = callbackArg.parameters;
  if (
    !parameter ||
    parameter.initializer ||
    parameter.dotDotDotToken ||
    indexParameter?.initializer ||
    indexParameter?.dotDotDotToken
  ) {
    return reader.fail(callbackArg);
  }
  const binding = `item${env.level}`;
  const scope = { ...env, level: env.level + 1, locals: new Map(env.locals) };
  driver.bindPattern(parameter.name, { op: "var", name: binding }, { env: scope });
  let indexBinding: string | undefined;
  if (indexParameter !== undefined) {
    indexBinding = `index${env.level}`;
    driver.bindPattern(indexParameter.name, { op: "var", name: indexBinding }, { env: scope });
  }
  const opt = optionalProp(isOptional);
  if (op === "map") {
    return {
      op: "map",
      ...opt,
      list,
      binding,
      ...(indexBinding !== undefined && { indexBinding }),
      mapper: driver.lowerBody(callbackArg, scope),
    };
  }
  return {
    op,
    ...opt,
    list,
    binding,
    ...(indexBinding !== undefined && { indexBinding }),
    predicate: condition(driver.lowerBody(callbackArg, scope)),
  };
}

function lowerSliceOrSplitOrJoin(
  op: string,
  receiver: Expr,
  options: {
    readonly node: ts.CallExpression;
    readonly isOptional: boolean;
    readonly env: Environment;
    readonly reader: CollectionReader;
  },
): Expr | undefined {
  const { node, isOptional, env, reader } = options;
  const args = node.arguments;
  const opt = optionalProp(isOptional);
  if (op === "slice") {
    if (args.length > 2) {
      return reader.fail(node);
    }
    const [startArg, endArg] = args;
    return {
      op: "slice",
      ...opt,
      target: receiver,
      ...(startArg !== undefined && { start: reader.read(startArg, env) }),
      ...(endArg !== undefined && { end: reader.read(endArg, env) }),
    };
  }
  if (op === "split") {
    const [sepArg, limitArg, extra] = args;
    if (!sepArg || extra) {
      return reader.fail(node);
    }
    return {
      op: "split",
      ...opt,
      target: receiver,
      separator: reader.read(sepArg, env),
      ...(limitArg !== undefined && { limit: reader.read(limitArg, env) }),
    };
  }
  if (op === "join") {
    const [sepArg, extra] = args;
    if (extra) {
      return reader.fail(node);
    }
    return {
      op: "join",
      ...opt,
      list: receiver,
      ...(sepArg !== undefined && { separator: reader.read(sepArg, env) }),
    };
  }
  return undefined;
}

function lowerReplaceMethod(
  op: "replace" | "replaceAll",
  receiver: Expr,
  options: {
    readonly node: ts.CallExpression;
    readonly isOptional: boolean;
    readonly env: Environment;
    readonly reader: CollectionReader;
  },
): Expr {
  const { node, isOptional, env, reader } = options;
  const [searchArg, replacementArg, extra] = node.arguments;
  if (!(searchArg && replacementArg) || extra) {
    return reader.fail(node);
  }
  return {
    op: "replace",
    ...optionalProp(isOptional),
    ...(op === "replaceAll" && { all: true as const }),
    target: receiver,
    search: reader.read(searchArg, env),
    replacement: reader.read(replacementArg, env),
  };
}

function lowerStringMethod(
  op: string,
  receiver: Expr,
  options: {
    readonly node: ts.CallExpression;
    readonly isOptional: boolean;
    readonly env: Environment;
    readonly reader: CollectionReader;
  },
): Expr | undefined {
  const sliceOrSplit = lowerSliceOrSplitOrJoin(op, receiver, options);
  if (sliceOrSplit !== undefined) {
    return sliceOrSplit;
  }
  if (op === "replace" || op === "replaceAll") {
    return lowerReplaceMethod(op, receiver, options);
  }
  const { node, isOptional, env, reader } = options;
  const args = node.arguments;
  const opt = optionalProp(isOptional);
  if (op === "trim") {
    if (args.length > 0) {
      return reader.fail(node);
    }
    return { op: "trim", ...opt, target: receiver };
  }
  if (op === "startsWith" || op === "endsWith") {
    const [searchArg, posArg, extra] = args;
    if (!searchArg || extra) {
      return reader.fail(node);
    }
    return {
      op,
      ...opt,
      target: receiver,
      search: reader.read(searchArg, env),
      ...(posArg !== undefined && { position: reader.read(posArg, env) }),
    };
  }
  return undefined;
}

function lowerCollectionCall(node: ts.CallExpression, driver: CollectionDriver): Expr {
  const { env, reader } = driver;
  const target = node.expression;
  if (!ts.isPropertyAccessExpression(target)) {
    return reader.fail(node);
  }
  const op = target.name.text;
  const isOptional = ts.isCallChain(node);
  const [arg] = node.arguments;
  if (!isOptional && op === "isSafeInteger" && target.expression.getText() === "Number") {
    if (!arg || node.arguments.length !== 1) {
      return reader.fail(node);
    }
    return { op: "integer", target: reader.read(arg, env) };
  }
  const receiver = reader.read(target.expression, env);
  const stringMethod = lowerStringMethod(op, receiver, { node, isOptional, env, reader });
  if (stringMethod !== undefined) {
    return stringMethod;
  }
  if (!arg || node.arguments.length !== 1) {
    return reader.fail(node);
  }
  if (op === "includes") {
    return {
      op: "includes",
      ...optionalProp(isOptional),
      list: receiver,
      value: reader.read(arg, env),
    };
  }
  if (op === "every" || op === "some" || op === "filter" || op === "map") {
    return lowerCallbackMethod(op, receiver, { callbackArg: arg, isOptional, driver });
  }
  return reader.fail(node);
}

export type { CollectionDriver, CollectionReader };
export { lowerCollectionCall };
