import ts from "typescript";
import { condition } from "./lower-condition.adapter.ts";
import type { Expr } from "./expr.policy.ts";
import type { Environment, Helper } from "./helper-scope.adapter.ts";

interface Reader {
  read(node: ts.Expression, env: Environment): Expr;
  fail(node: ts.Node, message?: string): never;
}

function plainBinding(element: ts.BindingElement, reader: Reader): void {
  if (element.initializer || element.dotDotDotToken) {
    reader.fail(element);
  }
}
function bind(pattern: ts.BindingName, value: Expr, env: Environment, reader: Reader): void {
  if (ts.isIdentifier(pattern)) {
    env.locals.set(pattern.text, value);
    return;
  }
  for (const [index, element] of pattern.elements.entries()) {
    if (ts.isBindingElement(element)) {
      plainBinding(element, reader);
      const key = element.propertyName ?? element.name;
      if (ts.isArrayBindingPattern(pattern)) {
        bind(element.name, { op: "get", target: value, key: { op: "lit", value: index } }, env, reader);
      } else if (ts.isIdentifier(key) || ts.isStringLiteral(key)) {
        bind(element.name, { op: "get", target: value, key: key.text }, env, reader);
      } else {
        reader.fail(element);
      }
    }
  }
}

function body(fn: Helper, env: Environment, reader: Reader): Expr {
  if (!fn.body) {
    return reader.fail(fn);
  }
  if (!ts.isBlock(fn.body)) {
    return reader.read(fn.body, env);
  }
  for (const statement of fn.body.statements) {
    if (ts.isReturnStatement(statement) && statement.expression && statement === fn.body.statements.at(-1)) {
      return reader.read(statement.expression, env);
    }
    if (
      !ts.isVariableStatement(statement) ||
      statement.declarationList.getFirstToken()?.kind !== ts.SyntaxKind.ConstKeyword
    ) {
      return reader.fail(statement);
    }
    for (const decl of statement.declarationList.declarations) {
      if (!decl.initializer) {
        return reader.fail(decl);
      }
      bind(decl.name, reader.read(decl.initializer, env), env, reader);
    }
  }
  return reader.fail(fn, "missing return");
}

function localCall(node: ts.CallExpression, fn: Helper, env: Environment, reader: Reader): Expr {
  if (
    fn.modifiers?.some((m) => m.kind === ts.SyntaxKind.AsyncKeyword) === true ||
    (ts.isFunctionDeclaration(fn) && fn.asteriskToken) ||
    fn.parameters.length !== node.arguments.length
  ) {
    return reader.fail(node, "expected pure helper of matching arity");
  }
  if (env.active.includes(fn)) {
    return reader.fail(node, "recursive helper");
  }
  const scope = {
    ...env,
    locals: new Map<string, Expr>(),
    state: "",
    event: "",
    active: [...env.active, fn],
  };
  for (const [i, param] of fn.parameters.entries()) {
    const arg = node.arguments[i];
    if (!arg || param.dotDotDotToken || param.initializer) {
      return reader.fail(param);
    }
    bind(param.name, reader.read(arg, env), scope, reader);
  }
  return body(fn, scope, reader);
}

function collection(node: ts.CallExpression, env: Environment, reader: Reader): Expr {
  const target = node.expression;
  if (!ts.isPropertyAccessExpression(target) || target.questionDotToken || node.questionDotToken) {
    return reader.fail(node);
  }
  const op = target.name.text;
  const [arg] = node.arguments;
  if (op === "trim" && !arg) {
    return { op: "trim", target: reader.read(target.expression, env) };
  }
  if (!arg || node.arguments.length !== 1) {
    return reader.fail(node);
  }
  if (op === "isSafeInteger" && target.expression.getText() === "Number") {
    return { op: "integer", target: reader.read(arg, env) };
  }
  if (op !== "every" && op !== "some" && op !== "includes") {
    return reader.fail(node);
  }
  const list = reader.read(target.expression, env);
  if (op === "includes") {
    return { op, list, value: reader.read(arg, env) };
  }
  if (!ts.isArrowFunction(arg) || arg.modifiers?.length || arg.parameters.length !== 1) {
    return reader.fail(arg, "expected one pure predicate parameter");
  }
  const [parameter] = arg.parameters;
  if (!parameter || parameter.initializer || parameter.dotDotDotToken) {
    return reader.fail(arg);
  }
  const binding = `item${env.level}`;
  const scope = { ...env, level: env.level + 1, locals: new Map(env.locals) };
  bind(parameter.name, { op: "var", name: binding }, scope, reader);
  return { op, list, binding, predicate: condition(body(arg, scope, reader)) };
}

export { bind, collection, localCall };
