import ts from "typescript";
import type { Expr } from "./expr.policy.ts";
import type { Environment, Helper } from "./helper-scope.adapter.ts";
import { type CollectionReader, lowerCollectionCall } from "./lower-collection.adapter.ts";
import { condition } from "./lower-condition.adapter.ts";

type Reader = CollectionReader;
const MAX_HELPER_DEPTH = 32;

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
      } else if (ts.isIdentifier(key) || ts.isStringLiteralLike(key)) {
        bind(element.name, { op: "get", target: value, key: key.text }, env, reader);
      } else {
        reader.fail(element);
      }
    }
  }
}

function lowerHelperClause(clause: ts.Statement, env: Environment, reader: Reader): Expr {
  const scope = { ...env, locals: new Map(env.locals) };
  if (ts.isBlock(clause)) {
    return helperStatementBlock(clause.statements, scope, { reader, at: clause });
  }
  return helperStatementBlock([clause], scope, { reader, at: clause });
}

function lowerHelperVariableStatement(head: ts.VariableStatement, env: Environment, reader: Reader): void {
  if (head.declarationList.getFirstToken()?.kind !== ts.SyntaxKind.ConstKeyword) {
    reader.fail(head);
  }
  for (const decl of head.declarationList.declarations) {
    if (!decl.initializer) {
      reader.fail(decl);
    }
    bind(decl.name, reader.read(decl.initializer, env), env, reader);
  }
}

function lowerHelperIfStatement(
  head: ts.IfStatement,
  rest: readonly ts.Statement[],
  options: { readonly env: Environment; readonly reader: Reader },
): Expr {
  const { env, reader } = options;
  if (head.elseStatement && rest.length > 0) {
    return reader.fail(head);
  }
  const cond = condition(reader.read(head.expression, env));
  const whenTrue = lowerHelperClause(head.thenStatement, env, reader);
  let whenFalse: Expr;
  if (head.elseStatement) {
    whenFalse = lowerHelperClause(head.elseStatement, env, reader);
  } else {
    const elseScope = { ...env, locals: new Map(env.locals) };
    whenFalse = helperStatementBlock(rest, elseScope, { reader, at: head });
  }
  return { op: "if", cond, whenTrue, whenFalse };
}

function helperStatementBlock(
  statements: readonly ts.Statement[],
  env: Environment,
  options: { readonly reader: Reader; readonly at: ts.Node },
): Expr {
  const { reader, at } = options;
  const [head, ...rest] = statements;
  if (head === undefined) {
    return reader.fail(at, "missing return");
  }
  if (ts.isReturnStatement(head) && head.expression && rest.length === 0) {
    return reader.read(head.expression, env);
  }
  if (ts.isVariableStatement(head)) {
    lowerHelperVariableStatement(head, env, reader);
    return helperStatementBlock(rest, env, options);
  }
  if (ts.isIfStatement(head)) {
    return lowerHelperIfStatement(head, rest, { env, reader });
  }
  return reader.fail(head);
}

function body(fn: Helper, env: Environment, reader: Reader): Expr {
  if (!fn.body) {
    return reader.fail(fn);
  }
  if (!ts.isBlock(fn.body)) {
    return reader.read(fn.body, env);
  }
  return helperStatementBlock(fn.body.statements, env, { reader, at: fn });
}

function unwrapHelperArg(node: ts.Expression): ts.Expression {
  if (
    ts.isParenthesizedExpression(node) ||
    ts.isNonNullExpression(node) ||
    ts.isAsExpression(node) ||
    ts.isSatisfiesExpression(node)
  ) {
    return unwrapHelperArg(node.expression);
  }
  return node;
}

function matchedScopeParamName(
  arg: ts.Expression,
  paramName: ts.BindingName,
  expected: string | undefined,
): string | undefined {
  if (
    expected !== undefined &&
    expected !== "" &&
    ts.isIdentifier(arg) &&
    arg.text === expected &&
    ts.isIdentifier(paramName)
  ) {
    return paramName.text;
  }
  return undefined;
}

function bindHelperCallScope(
  node: ts.CallExpression,
  fn: Helper,
  env: Environment,
  reader: Reader,
): Environment {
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
  let stateName = "";
  let eventName = "";
  const locals = new Map<string, Expr>();
  const scopeBase: Environment = {
    ...env,
    locals,
    replies: new Map<string, string>(),
    state: "",
    event: "",
    active: [...env.active, fn],
  };
  for (const [index, param] of fn.parameters.entries()) {
    const rawArg = node.arguments[index];
    if (!rawArg || param.dotDotDotToken || param.initializer) {
      return reader.fail(param);
    }
    const arg = unwrapHelperArg(rawArg);
    const matchedState = matchedScopeParamName(arg, param.name, env.state);
    const matchedEvent = matchedScopeParamName(arg, param.name, env.event);
    if (matchedState !== undefined) {
      stateName = matchedState;
    } else if (matchedEvent === undefined) {
      bind(param.name, reader.read(arg, env), scopeBase, reader);
    } else {
      eventName = matchedEvent;
    }
  }
  return { ...scopeBase, state: stateName, event: eventName };
}

function localCall(node: ts.CallExpression, fn: Helper, env: Environment, reader: Reader): Expr {
  const scope = bindHelperCallScope(node, fn, env, reader);
  return body(fn, scope, reader);
}

function pinnedCall(
  node: ts.CallExpression,
  name: string,
  options: { readonly env: Environment; readonly pinned: string; readonly reader: Reader },
): Expr {
  const { env, pinned, reader } = options;
  const source = ts.createSourceFile(
    `${name}.ts`,
    `(${pinned})`,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS,
  );
  const [statement] = source.statements;
  if (!statement || source.statements.length !== 1 || !ts.isExpressionStatement(statement)) {
    return reader.fail(node, "invalid pinned helper");
  }
  const arrow = unwrapHelperArg(statement.expression);
  if (
    !ts.isArrowFunction(arrow) ||
    (arrow.modifiers?.length ?? 0) > 0 ||
    ts.isBlock(arrow.body) ||
    arrow.parameters.length !== node.arguments.length
  ) {
    return reader.fail(node, "expected pinned expression arrow of matching arity");
  }
  const locals = new Map<string, Expr>();
  for (const [index, param] of arrow.parameters.entries()) {
    const arg = node.arguments[index];
    if (!(arg && ts.isIdentifier(param.name)) || param.initializer || param.dotDotDotToken) {
      return reader.fail(param);
    }
    locals.set(param.name.text, reader.read(arg, env));
  }
  return reader.read(arrow.body, { ...env, event: "", state: "", locals, helpers: {} });
}

function inlineHelperCall(
  node: ts.CallExpression,
  name: string,
  options: { readonly env: Environment; readonly reader: Reader },
): Expr {
  const { env, reader } = options;
  if (env.locals.has(name) || name === env.state || name === env.event) {
    return reader.fail(node, "not a callable helper");
  }
  const helper = env.library(node.getSourceFile()).get(name);
  if (helper) {
    if (env.active.length >= MAX_HELPER_DEPTH) {
      return reader.fail(node, "helper depth exceeded");
    }
    return localCall(node, helper, env, reader);
  }
  const pinned = env.helpers[name];
  if (typeof pinned !== "string" || !Object.hasOwn(env.helpers, name)) {
    return reader.fail(node, "unregistered or impure call");
  }
  return pinnedCall(node, name, { env, pinned, reader });
}

function collection(node: ts.CallExpression, env: Environment, reader: Reader): Expr {
  return lowerCollectionCall(node, {
    env,
    reader,
    bindPattern(pattern: ts.BindingName, value: Expr, options: { env: Environment }): void {
      bind(pattern, value, options.env, reader);
    },
    lowerBody(fn: Helper, innerEnv: Environment): Expr {
      return body(fn, innerEnv, reader);
    },
  });
}

export { bind, bindHelperCallScope, collection, inlineHelperCall, localCall, MAX_HELPER_DEPTH };
