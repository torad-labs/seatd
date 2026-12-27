import ts from "typescript";
import type { Expr } from "./expr.policy.ts";
import {
  type Environment,
  expression,
  fail,
  fields,
  literal,
  properties,
  type Role,
  unwrap,
} from "./lower-expression.adapter.ts";
import { intent } from "./lower-intent.adapter.ts";

function combine(cond: Expr, guard: Expr | undefined): Expr {
  if (guard) {
    return { op: "and", args: [cond, guard] };
  }
  return cond;
}
interface Branch {
  guard?: Expr;
  value: string;
}
function cases(node: ts.Expression, env: Environment): Branch[] {
  const value = unwrap(node);
  if (ts.isConditionalExpression(value)) {
    return guarded(expression(value.condition, env), {
      yes: cases(value.whenTrue, env),
      no: cases(value.whenFalse, env),
    });
  }
  if (env.role === "on") {
    return [{ value: intent(value, env) }];
  }
  if (env.role === "reduce") {
    return [{ value: JSON.stringify(fields(value, env)) }];
  }
  if (ts.isStringLiteralLike(value)) {
    return [{ value: JSON.stringify({ to: value.text }) }];
  }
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
function guarded(cond: Expr, { yes, no }: { yes: Branch[]; no: Branch[] }): Branch[] {
  const branches = yes.map(
    (row): Branch => ({
      guard: combine(cond, row.guard),
      value: row.value,
    }),
  );
  return [...branches, ...no];
}

function branch(statement: ts.Statement, env: Environment): Branch[] {
  const scope = { ...env, locals: new Map(env.locals) };
  if (ts.isBlock(statement)) {
    return block(statement.statements, scope, { at: statement });
  }
  return block([statement], scope, { at: statement });
}
function defineLocals(list: ts.VariableDeclarationList, env: Environment): void {
  if (list.getFirstToken()?.kind !== ts.SyntaxKind.ConstKeyword) {
    fail(list.parent);
  }
  for (const decl of list.declarations) {
    if (!(ts.isIdentifier(decl.name) && decl.initializer)) {
      fail(decl);
    }
    env.locals.set(decl.name.text, expression(decl.initializer, env));
  }
}
function conditional(
  head: ts.IfStatement,
  env: Environment,
  { rest }: { rest: readonly ts.Statement[] },
): Branch[] {
  if (head.elseStatement && rest.length > 0) {
    return fail(head);
  }
  const cond = expression(head.expression, env);
  const yes = branch(head.thenStatement, env);
  if (head.elseStatement) {
    return guarded(cond, { yes, no: branch(head.elseStatement, env) });
  }
  return guarded(cond, { yes, no: block(rest, env, { at: head }) });
}
function block(statements: readonly ts.Statement[], env: Environment, { at }: { at: ts.Node }): Branch[] {
  const head = statements.at(0);
  if (head === undefined) {
    return fail(at, "missing return");
  }
  const rest = statements.slice(1);
  if (ts.isReturnStatement(head) && head.expression && rest.length === 0) {
    return cases(head.expression, env);
  }
  if (ts.isVariableStatement(head)) {
    defineLocals(head.declarationList, env);
    return block(rest, env, { at });
  }
  if (ts.isIfStatement(head)) {
    return conditional(head, env, { rest });
  }
  return fail(head);
}
interface Options {
  role: Role;
  helpers: Readonly<Record<string, string>>;
  signature?: Map<string, ts.Expression>;
  sealed?: Set<string>;
}
function environment(
  fn: ts.ArrowFunction,
  { role, helpers, signature = new Map<string, ts.Expression>(), sealed = new Set<string>() }: Options,
): Environment {
  if ((fn.modifiers?.length ?? 0) > 0 || fn.parameters.length > 2) {
    return fail(fn);
  }
  const params = fn.parameters.map((param) => {
    if (!ts.isIdentifier(param.name) || param.initializer || param.dotDotDotToken) {
      return fail(param);
    }
    return param.name.text;
  });
  const reads = signature.get("reads");
  if (reads && !ts.isArrayLiteralExpression(reads)) {
    return fail(reads, "expected literal reads");
  }
  let [event = "", state = ""] = params;
  if (role === "reduce") {
    [event, state] = [state, event];
  }
  return {
    role,
    signature,
    sealed,
    helpers,
    locals: new Map(),
    reads: new Set(reads?.elements.map((entry) => literal(entry, fn))),
    event,
    state,
  };
}
function lower(fn: ts.ArrowFunction, options: Options): string {
  const env = environment(fn, options);
  let rows: Branch[];
  if (ts.isBlock(fn.body)) {
    rows = block(fn.body.statements, env, { at: fn });
  } else {
    rows = cases(fn.body, env);
  }
  const [first] = rows;
  if (!first) {
    return fail(fn);
  }
  if (options.role === "reduce") {
    if (rows.length !== 1) {
      return fail(fn, "put reducer conditions inside patch fields");
    }
    return `{},{compute:${first.value}}`;
  }
  const isController = options.role === "on";
  if (isController && rows.length === 1) {
    return first.value;
  }
  let prefix = "...";
  if (isController) {
    prefix = "intent:";
  }
  const body = rows
    .map((row) => {
      let guard = "";
      if (row.guard) {
        guard = `guard:${JSON.stringify(row.guard)},`;
      }
      return `{${guard}${prefix}${row.value}}`;
    })
    .join(",");
  if (isController) {
    return `{kind:'match',branches:[${body}]}`;
  }
  return `[${body}]`;
}

export { lower };
