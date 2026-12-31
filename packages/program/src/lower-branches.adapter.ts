import ts from "typescript";
import type { Expr } from "./expr.policy.ts";
import type { Environment, HelperScope, Role } from "./helper-scope.adapter.ts";
import { condition } from "./lower-condition.adapter.ts";
import { expression, fail, fields, literal, properties, unwrap } from "./lower-expression.adapter.ts";
import { bind } from "./lower-helper.adapter.ts";
import { intent, replyExpression } from "./lower-intent.adapter.ts";
import {
  createSingleExitHelperLowerer,
  type IntentBranchDriver,
  type LoweredBranch,
  lowerIntentHelperBranches,
  renderGuardedReduction,
  resolveIntentHelperTarget,
} from "./lower-intent-helper.adapter.ts";
import { injectStaticProposals } from "./lower-proposal.adapter.ts";

type Branch = LoweredBranch;

function combine(cond: Expr, guard: Expr | undefined): Expr {
  if (guard) {
    return { op: "and", args: [cond, guard] };
  }
  return cond;
}

const BRANCH_DRIVER: IntentBranchDriver = {
  lowerBlock: block,
  lowerCases: cases,
};

const lowerSingleExitHelper = createSingleExitHelperLowerer(BRANCH_DRIVER);

function cases(node: ts.Expression, env: Environment): Branch[] {
  const value = unwrap(node);
  if (ts.isConditionalExpression(value)) {
    return guarded(expression(value.condition, env), {
      yes: cases(value.whenTrue, env),
      no: cases(value.whenFalse, env),
    });
  }
  if (env.role === "on") {
    if (ts.isCallExpression(value)) {
      const helper = resolveIntentHelperTarget(value, env);
      if (helper !== undefined) {
        return lowerIntentHelperBranches(value, helper, { env, driver: BRANCH_DRIVER });
      }
    }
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
  const branches = yes.map((row): Branch => {
    let mergedGuard = condition(cond);
    if (row.guard) {
      mergedGuard = combine(mergedGuard, row.guard);
    }
    return { guard: mergedGuard, value: row.value };
  });
  return [...branches, ...no];
}

function branch(statement: ts.Statement, env: Environment): Branch[] {
  const scope = { ...env, locals: new Map(env.locals), replies: new Map(env.replies) };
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
    if (!decl.initializer) {
      fail(decl);
    }
    const reply = replyExpression(decl.initializer, env);
    if (reply === undefined) {
      bind(decl.name, expression(decl.initializer, env), env, { read: expression, fail });
    } else {
      if (!ts.isIdentifier(decl.name)) {
        fail(decl);
      }
      env.replies.set(decl.name.text, reply);
    }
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
  library: HelperScope;
  helpers: Readonly<Record<string, string>>;
  signature?: Map<string, ts.Expression>;
  sealed?: Set<string>;
  inferredReads?: Set<string>;
  sdkAliases?: ReadonlyMap<string, string>;
  sdkNamespaces?: ReadonlySet<string>;
  inspectCapture?(value: ts.Expression): void;
}

function environment(fn: ts.ArrowFunction, options: Options): Environment {
  const {
    role,
    helpers,
    library,
    signature = new Map<string, ts.Expression>(),
    sealed = new Set<string>(),
    inferredReads,
    sdkAliases,
    sdkNamespaces,
    inspectCapture,
  } = options;
  if ((fn.modifiers?.length ?? 0) > 0 || fn.parameters.length > 2) {
    return fail(fn);
  }
  const params = fn.parameters.map((param) => {
    if (param.initializer || param.dotDotDotToken) {
      return fail(param);
    }
    if (ts.isIdentifier(param.name)) {
      return param.name.text;
    }
    return "";
  });
  const reads = signature.get("reads");
  let hasExplicitReads = false;
  let readsSet = inferredReads ?? new Set<string>();
  if (reads !== undefined) {
    if (!ts.isArrayLiteralExpression(reads)) {
      return fail(reads, "expected literal reads");
    }
    hasExplicitReads = true;
    readsSet = new Set(reads.elements.map((entry) => literal(entry, fn)));
  }
  let [event = "", state = ""] = params;
  if (role === "reduce") {
    [event, state] = [state, event];
  }
  return {
    role,
    library,
    active: [],
    level: 0,
    budget: { remaining: 4096 },
    replies: new Map(),
    signature,
    sealed,
    helpers,
    locals: new Map(),
    hasExplicitReads,
    reads: readsSet,
    event,
    state,
    ...(sdkAliases !== undefined && { sdkAliases }),
    ...(sdkNamespaces !== undefined && { sdkNamespaces }),
    ...(inspectCapture !== undefined && { inspectCapture }),
    lowerIntentHelper: lowerSingleExitHelper,
    staticProposals: new Map(),
  };
}

function bindDestructuredState(param: ts.ParameterDeclaration, env: Environment): void {
  if (env.role === "on" || !ts.isObjectBindingPattern(param.name)) {
    fail(param, "read context through ctx.state");
  }
  for (const element of param.name.elements) {
    const key = element.propertyName ?? element.name;
    if (!ts.isIdentifier(key) || element.initializer || element.dotDotDotToken) {
      fail(element);
    }
    bind(element.name, { op: "state", path: [key.text] }, env, { read: expression, fail });
  }
}

function bindParameters(fn: ts.ArrowFunction, env: Environment): void {
  const eventIndex = Number(env.role === "reduce");
  for (const [index, param] of fn.parameters.entries()) {
    if (!ts.isIdentifier(param.name)) {
      if (index === eventIndex) {
        bind(param.name, { op: "event", path: [] }, env, { read: expression, fail });
      } else {
        bindDestructuredState(param, env);
      }
    }
  }
}

function lower(fn: ts.ArrowFunction, options: Options): string {
  const env = environment(fn, options);
  bindParameters(fn, env);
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
  const finalize = (rendered: string): string =>
    injectStaticProposals(rendered, env.staticProposals ?? new Map());
  if (options.role === "reduce") {
    if (rows.length === 1) {
      return finalize(`{},{compute:${first.value}}`);
    }
    return finalize(renderGuardedReduction(rows));
  }
  const isController = options.role === "on";
  if (isController && rows.length === 1 && first.guard === undefined) {
    return finalize(first.value);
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
    return finalize(`{kind:'match',branches:[${body}]}`);
  }
  return finalize(`[${body}]`);
}

export { lower };
