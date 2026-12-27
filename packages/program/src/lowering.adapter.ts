import ts from "typescript";
import type { Expr } from "./expr.policy.ts";

const binary = new Map<string, "add" | "sub" | "mul" | "eq" | "neq" | "gt" | "gte" | "lt" | "lte">([
  ["+", "add"],
  ["-", "sub"],
  ["*", "mul"],
  ["===", "eq"],
  ["!==", "neq"],
  [">", "gt"],
  [">=", "gte"],
  ["<", "lt"],
  ["<=", "lte"],
]);

function fail(node: ts.Node, message = "impure or unsupported expression"): never {
  const file = node.getSourceFile();
  const at = file.getLineAndCharacterOfPosition(node.getStart());
  throw new Error(
    file.fileName +
      ":" +
      (at.line + 1) +
      ":" +
      (at.character + 1) +
      ": " +
      message +
      ": " +
      node.getText().slice(0, 100),
  );
}
function unwrap(node: ts.Expression): ts.Expression {
  if (ts.isParenthesizedExpression(node) || ts.isNonNullExpression(node) || ts.isAsExpression(node))
    return unwrap(node.expression);
  return node;
}
function properties(value: ts.Expression): Map<string, ts.Expression> {
  const node = unwrap(value);
  if (!ts.isObjectLiteralExpression(node)) return fail(node, "expected static object");
  const result = new Map<string, ts.Expression>();
  for (const prop of node.properties) {
    if (
      !(ts.isPropertyAssignment(prop) || ts.isShorthandPropertyAssignment(prop)) ||
      !(ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name))
    )
      return fail(prop);
    if (result.has(prop.name.text) || Object.hasOwn(Object.prototype, prop.name.text))
      return fail(prop, "invalid or duplicate field");
    result.set(prop.name.text, ts.isPropertyAssignment(prop) ? prop.initializer : prop.name);
  }
  return result;
}
function literal(node: ts.Expression | undefined, at: ts.Node): string {
  if (!node || !ts.isStringLiteralLike(node)) return fail(at, "expected literal name");
  return node.text;
}
function reference(node: ts.Expression): string {
  if (ts.isIdentifier(node)) return node.text;
  if (ts.isPropertyAccessExpression(node)) return reference(node.expression) + "." + node.name.text;
  return fail(node, "expected declared handle");
}
function portName(node: ts.Expression): string {
  return ts.isStringLiteralLike(node) ? JSON.stringify(node.text) : reference(node) + ".name";
}
type Role = "on" | "reduce" | "spec";
interface Environment {
  readonly role: Role;
  readonly event?: string;
  readonly state?: string;
  readonly reads: Set<string>;
  readonly sealed: Set<string>;
  readonly helpers: Readonly<Record<string, string>>;
  readonly locals: Map<string, Expr>;
  readonly signature: Map<string, ts.Expression>;
}

function expression(raw: ts.Expression, env: Environment): Expr {
  const node = unwrap(raw);
  if (ts.isStringLiteralLike(node)) return { op: "lit", value: node.text };
  if (ts.isNumericLiteral(node)) return { op: "lit", value: Number(node.text) };
  if (node.kind === ts.SyntaxKind.NullKeyword) return { op: "lit", value: null };
  if (node.kind === ts.SyntaxKind.TrueKeyword || node.kind === ts.SyntaxKind.FalseKeyword)
    return { op: "lit", value: node.kind === ts.SyntaxKind.TrueKeyword };
  if (ts.isIdentifier(node) || ts.isPropertyAccessExpression(node)) {
    const parts = reference(node).split(".");
    const root = parts.shift();
    if (root === env.state && root !== undefined) {
      if (env.role === "on") {
        if (parts.shift() !== "state" || !env.reads.has(parts[0] ?? "") || env.sealed.has(parts[0] ?? ""))
          return fail(node, "undeclared or sealed state read");
      }
      if (!parts.length) return fail(node, "whole state is private");
      return { op: "state", path: parts };
    }
    if (root === env.event && root !== undefined) return { op: "event", path: parts };
    let value = env.locals.get(root ?? "");
    if (!value) return fail(node, "unbound or impure reference");
    for (const key of parts) value = { op: "get", target: value, key };
    return value;
  }
  if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
    const name = node.expression.text;
    const pinned = env.helpers[name];
    if (typeof pinned !== "string" || !Object.hasOwn(env.helpers, name))
      return fail(node, "unregistered or impure call");
    const source = ts.createSourceFile(
      name + ".ts",
      "(" + pinned + ")",
      ts.ScriptTarget.Latest,
      true,
      ts.ScriptKind.TS,
    );
    const [statement] = source.statements;
    if (!statement || source.statements.length !== 1 || !ts.isExpressionStatement(statement))
      return fail(node, "invalid pinned helper");
    const arrow = unwrap(statement.expression);
    if (
      !ts.isArrowFunction(arrow) ||
      arrow.modifiers?.length ||
      ts.isBlock(arrow.body) ||
      arrow.parameters.length !== node.arguments.length
    )
      return fail(node, "expected pinned expression arrow of matching arity");
    const locals = new Map<string, Expr>();
    for (const [index, param] of arrow.parameters.entries()) {
      const arg = node.arguments[index];
      if (!arg || !ts.isIdentifier(param.name) || param.initializer || param.dotDotDotToken)
        return fail(param);
      locals.set(param.name.text, expression(arg, env));
    }
    return expression(arrow.body, { ...env, event: "", state: "", locals, helpers: {} });
  }
  if (ts.isObjectLiteralExpression(node)) return { op: "object", fields: fields(node, env) };
  if (ts.isArrayLiteralExpression(node))
    return { op: "array", elements: node.elements.map((e) => expression(e, env)) };
  if (ts.isPrefixUnaryExpression(node) && node.operator === ts.SyntaxKind.ExclamationToken)
    return { op: "not", arg: expression(node.operand, env) };
  if (ts.isConditionalExpression(node))
    return {
      op: "if",
      cond: expression(node.condition, env),
      whenTrue: expression(node.whenTrue, env),
      whenFalse: expression(node.whenFalse, env),
    };
  if (ts.isBinaryExpression(node)) {
    const operator = node.operatorToken.getText();
    const left = expression(node.left, env);
    const right = expression(node.right, env);
    if (operator === "&&" || operator === "||")
      return { op: operator === "&&" ? "and" : "or", args: [left, right] };
    const op = binary.get(operator);
    if (op) return { op, left, right };
  }
  return fail(node);
}
function fields(node: ts.Expression, env: Environment): Record<string, Expr> {
  return Object.fromEntries([...properties(node)].map(([key, value]) => [key, expression(value, env)]));
}
function payload(data: ts.Expression | undefined, env: Environment, schema: string): string {
  if (!data) return "{}";
  const value = expression(data, env);
  if (value.op === "object") return JSON.stringify(value.fields);
  return (
    "Object.fromEntries(Object.keys(" +
    schema +
    ").map(key=>[key,{op:'get',target:" +
    JSON.stringify(value) +
    ",key}]))"
  );
}
function declared(env: Environment, kind: string, node: ts.Expression): void {
  const list = env.signature.get(kind);
  if (
    !(
      list &&
      ts.isArrayLiteralExpression(list) &&
      list.elements.some(
        (item) =>
          item.getText() === node.getText() ||
          (ts.isStringLiteralLike(node) && ts.isStringLiteralLike(item) && item.text === node.text),
      )
    )
  )
    fail(node, "undeclared " + kind);
}
function intent(raw: ts.Expression, env: Environment): string {
  const node = unwrap(raw);
  if (!ts.isCallExpression(node)) return fail(node, "return a declared intent");
  const callee = reference(node.expression);
  const [arg, data, extra] = node.arguments;
  if (!arg || extra) return fail(node);
  if (callee.includes(".actions.")) {
    declared(env, "requests", node.expression);
    const options = data ? properties(data) : new Map<string, ts.Expression>();
    const cleanups = options.get("onExit");
    if (options.size && (!cleanups || options.size !== 1)) fail(node, "unsupported request options");
    let suffix = "";
    if (cleanups) {
      if (!ts.isArrayLiteralExpression(cleanups)) return fail(cleanups);
      const items = cleanups.elements.map((item) => {
        if (!ts.isCallExpression(item) || !reference(item.expression).includes(".actions."))
          return fail(item);
        const action = reference(item.expression);
        declared(env, "requests", item.expression);
        if (item.arguments.length !== 1) return fail(item);
        return (
          "{action:" +
          action +
          ".key,cap:" +
          action +
          ".owner,payload:" +
          payload(item.arguments[0], env, action + ".input") +
          "}"
        );
      });
      suffix = ",onExit:[" + items.join(",") + "]";
    }
    return (
      "{kind:'request',action:" +
      callee +
      ".key,cap:" +
      callee +
      ".owner,reads:{},payload:" +
      payload(arg, env, callee + ".input") +
      suffix +
      "}"
    );
  }
  if (callee === "stop") {
    declared(env, "stops", arg);
    const label = literal(arg, node);
    const list = env.signature.get("stops");
    const first = list && ts.isArrayLiteralExpression(list) ? list.elements[0] : undefined;
    const disposition = ["incomplete", "failed", "not-ready"].includes(label)
      ? "failure"
      : ["success", "failure", "graduated", "exhausted"].includes(label)
        ? label
        : first && literal(first, node) === label
          ? "success"
          : "failure";
    return JSON.stringify({
      kind: "stop",
      disposition,
      ...(label !== disposition && { label }),
      ...(data && { evidence: expression(data, env) }),
    });
  }
  if (callee === "emit" || callee === "attach") {
    declared(env, callee === "emit" ? "emits" : "attaches", arg);
    return (
      "{kind:'" +
      callee +
      "',port:" +
      portName(arg) +
      ",payload:" +
      payload(data, env, ts.isStringLiteralLike(arg) ? "{}" : reference(arg) + ".schema") +
      "}"
    );
  }
  if (callee === "choose" && data) {
    declared(env, "chooses", arg);
    const opts = properties(data);
    const context = opts.get("context");
    const choices = opts.get("options");
    if (!context || !ts.isArrayLiteralExpression(context) || !choices) return fail(node);
    const names = context.elements.map((item) => literal(item, node));
    if (names.some((key) => !env.reads.has(key))) fail(context, "undeclared menu read");
    const entries = [...properties(choices)].map(
      ([key, value]) => JSON.stringify(key) + ":" + intent(value, env),
    );
    const fallback = opts.get("defaultOption");
    return (
      "{kind:'choose',port:" +
      portName(arg) +
      ",context:" +
      JSON.stringify(names) +
      ",options:{" +
      entries.join(",") +
      "}" +
      (fallback ? ",defaultOption:" + JSON.stringify(literal(fallback, node)) : "") +
      "}"
    );
  }
  if ((callee === "awakeable" || callee === env.state + ".awakeable") && data) {
    declared(env, "wakes", arg);
    const options = properties(data);
    const timeout = options.get("deadlineMs");
    const expire = options.get("onExpire");
    if (!timeout || !ts.isNumericLiteral(timeout) || !expire) return fail(node);
    return (
      "{kind:'awakeable',port:" +
      portName(arg) +
      ",deadlineMs:" +
      Number(timeout.text) +
      ",onExpire:" +
      intent(expire, env) +
      "}"
    );
  }
  return fail(node);
}
interface Branch {
  guard?: Expr;
  value: string;
}
function cases(node: ts.Expression, env: Environment): Branch[] {
  const value = unwrap(node);
  if (ts.isConditionalExpression(value)) {
    return guarded(expression(value.condition, env), cases(value.whenTrue, env), cases(value.whenFalse, env));
  }
  if (env.role === "on") return [{ value: intent(value, env) }];
  if (env.role === "reduce") return [{ value: JSON.stringify(fields(value, env)) }];
  if (ts.isStringLiteralLike(value)) return [{ value: JSON.stringify({ to: value.text }) }];
  const props = properties(value);
  const state = props.get("state");
  return [
    {
      value: JSON.stringify({
        to: literal(props.get("to"), node),
        ...(state && { patch: fields(state, env) }),
      }),
    },
  ];
}
function guarded(cond: Expr, yes: Branch[], no: Branch[]): Branch[] {
  const branches = yes.map(
    (branch): Branch => ({
      guard: branch.guard ? { op: "and", args: [cond, branch.guard] } : cond,
      value: branch.value,
    }),
  );
  return [...branches, ...no];
}
function block(statements: readonly ts.Statement[], env: Environment, at: ts.Node): Branch[] {
  const [head, ...rest] = statements;
  if (!head) return fail(at, "missing return");
  if (ts.isReturnStatement(head) && head.expression && !rest.length) return cases(head.expression, env);
  if (ts.isVariableStatement(head) && head.declarationList.flags & ts.NodeFlags.Const) {
    for (const decl of head.declarationList.declarations) {
      if (!ts.isIdentifier(decl.name) || !decl.initializer) return fail(decl);
      env.locals.set(decl.name.text, expression(decl.initializer, env));
    }
    return block(rest, env, at);
  }
  if (ts.isIfStatement(head)) {
    const branch = (item: ts.Statement) =>
      block(ts.isBlock(item) ? item.statements : [item], { ...env, locals: new Map(env.locals) }, head);
    if (head.elseStatement && rest.length) return fail(head);
    return guarded(
      expression(head.expression, env),
      branch(head.thenStatement),
      head.elseStatement ? branch(head.elseStatement) : block(rest, env, head),
    );
  }
  return fail(head);
}
function lower(
  fn: ts.ArrowFunction,
  role: Role,
  helpers: Readonly<Record<string, string>>,
  signature = new Map<string, ts.Expression>(),
  sealed = new Set<string>(),
): string {
  if (fn.modifiers?.length || fn.parameters.length > 2) return fail(fn);
  const params = fn.parameters.map((param) => {
    if (!ts.isIdentifier(param.name) || param.initializer || param.dotDotDotToken) return fail(param);
    return param.name.text;
  });
  const reads = signature.get("reads");
  if (reads && !ts.isArrayLiteralExpression(reads)) return fail(reads, "expected literal reads");
  const env: Environment = {
    role,
    signature,
    sealed,
    helpers,
    locals: new Map(),
    reads: new Set(reads?.elements.map((e) => literal(e, fn))),
    event: params[role === "reduce" ? 1 : 0] ?? "",
    state: params[role === "reduce" ? 0 : 1] ?? "",
  };
  const rows = ts.isBlock(fn.body) ? block(fn.body.statements, env, fn) : cases(fn.body, env);
  const [first] = rows;
  if (!first) return fail(fn);
  if (role === "reduce") {
    if (rows.length !== 1) return fail(fn, "put reducer conditions inside patch fields");
    return "{},{compute:" + first.value + "}";
  }
  if (role === "on" && rows.length === 1) return first.value;
  const body = rows
    .map(
      (row) =>
        "{" +
        (row.guard ? "guard:" + JSON.stringify(row.guard) + "," : "") +
        (role === "on" ? "intent:" : "...") +
        row.value +
        "}",
    )
    .join(",");
  return role === "on" ? "{kind:'match',branches:[" + body + "]}" : "[" + body + "]";
}

// Earlier constructor syntax is trusted declaration code, but is not an escape hatch
// for side effects inside an on() callback.
function constructors(fn: ts.ArrowFunction, pattern: ts.ObjectBindingPattern): void {
  const names = new Set<string>();
  for (const entry of pattern.elements) {
    if (!ts.isIdentifier(entry.name) || entry.initializer || entry.dotDotDotToken) return fail(entry);
    names.add(entry.name.text);
  }
  if (fn.modifiers?.length || fn.parameters.length !== 1 || fn.parameters[0]?.initializer) return fail(fn);
  function inspect(node: ts.Node): void {
    if (ts.isCallExpression(node)) {
      const callee = reference(node.expression);
      if (!names.has(callee) && !callee.startsWith("expr.")) return fail(node);
    } else if (
      ts.isIdentifier(node) &&
      ["Date", "Math", "process", "Bun", "globalThis", "fetch"].includes(node.text)
    )
      return fail(node);
    else if (ts.isStatement(node) && !ts.isReturnStatement(node) && !ts.isBlock(node)) return fail(node);
    else if (
      ts.isAwaitExpression(node) ||
      ts.isNewExpression(node) ||
      ts.isBinaryExpression(node) ||
      ts.isPostfixUnaryExpression(node) ||
      ts.isPrefixUnaryExpression(node) ||
      ts.isFunctionLike(node)
    )
      return fail(node);
    ts.forEachChild(node, inspect);
  }
  inspect(fn.body);
}

/** Replace executable arrows with data before the trusted declaration module is bundled. */
export function lowerSource(
  file: string,
  text: string,
  helpers: Readonly<Record<string, string>> = {},
): string {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const sealed = new Set<string>();
  const aliases = new Map<string, string>();
  function collect(node: ts.Node): void {
    if (ts.isImportSpecifier(node) && node.propertyName) aliases.set(node.name.text, node.propertyName.text);
    if (ts.isCallExpression(node) && node.expression.getText() === "spec") {
      const [label, definition] = node.arguments;
      if (label && ts.isStringLiteralLike(label)) sealed.add(label.text);
      if (definition && ts.isObjectLiteralExpression(definition)) {
        const state = properties(definition).get("state");
        if (state && ts.isObjectLiteralExpression(state))
          for (const key of properties(state).keys()) sealed.add(key);
      }
    }
    ts.forEachChild(node, collect);
  }
  collect(source);
  const edits: { start: number; end: number; value: string }[] = [];
  const replace = (node: ts.ArrowFunction, value: string) =>
    edits.push({ start: node.getStart(), end: node.end, value });
  function visit(node: ts.Node): void {
    if (ts.isCallExpression(node)) {
      const method = node.expression.getText().split(".").at(-1) ?? "";
      const name = aliases.get(method) ?? method;
      const [arg, fn] = node.arguments;
      if (name === "spec" && fn && ts.isObjectLiteralExpression(fn)) {
        function transition(child: ts.Node): void {
          if (ts.isArrowFunction(child)) {
            replace(child, lower(child, "spec", helpers));
            return;
          }
          ts.forEachChild(child, transition);
        }
        transition(fn);
        return;
      }
      if (name === "reduce" && arg && fn && ts.isArrowFunction(fn)) {
        replace(fn, lower(fn, "reduce", helpers));
        return;
      }
      if (name === "on" && arg && fn && ts.isObjectLiteralExpression(arg)) {
        const signature = properties(arg);
        if (!ts.isArrowFunction(fn)) return fail(fn, "expected inline arrow");
        const parameter = fn.parameters[0];
        if (parameter && ts.isObjectBindingPattern(parameter.name) && signature.has("id"))
          return constructors(fn, parameter.name);
        replace(fn, lower(fn, "on", helpers, signature, sealed));
        return;
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  let result = text;
  for (const edit of edits.reverse())
    result = result.slice(0, edit.start) + edit.value + result.slice(edit.end);
  return result;
}
