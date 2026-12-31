import ts from "typescript";
import type { Expr } from "./expr.policy.ts";
import type { Environment, Helper } from "./helper-scope.adapter.ts";
import {
  expression,
  fail,
  isReferenceChain,
  MAX_HELPER_DEPTH,
  reference,
} from "./lower-expression.adapter.ts";
import { bindHelperCallScope } from "./lower-helper.adapter.ts";
import { isBuiltinIntentName, isDeclaredRequestCall, resolveSdkCallee } from "./lower-intent.adapter.ts";

interface LoweredBranch {
  guard?: Expr;
  value: string;
}

interface IntentBranchDriver {
  lowerBlock(
    statements: readonly ts.Statement[],
    env: Environment,
    options: { at: ts.Node },
  ): LoweredBranch[];
  lowerCases(node: ts.Expression, env: Environment): LoweredBranch[];
}

function resolveIntentHelperTarget(node: ts.CallExpression, env: Environment): Helper | undefined {
  if (node.questionDotToken || !isReferenceChain(node.expression)) {
    return undefined;
  }
  const callee = reference(node.expression);
  if (env.locals.has(callee) || callee === env.state || callee === env.event) {
    return undefined;
  }
  const sdkCallee = resolveSdkCallee(node.expression, callee, env);
  if (isDeclaredRequestCall(node, callee, env) || isBuiltinIntentName(sdkCallee, callee, env.state)) {
    return undefined;
  }
  return env.library(node.getSourceFile()).get(callee);
}

function lowerIntentHelperBranches(
  node: ts.CallExpression,
  helper: Helper,
  options: { readonly env: Environment; readonly driver: IntentBranchDriver },
): LoweredBranch[] {
  const { env, driver } = options;
  if (env.active.length >= MAX_HELPER_DEPTH) {
    return fail(node, "helper depth exceeded");
  }
  if (!helper.body) {
    return fail(helper);
  }
  const scope = bindHelperCallScope(node, helper, env, { read: expression, fail });
  if (ts.isBlock(helper.body)) {
    return driver.lowerBlock(helper.body.statements, scope, { at: helper });
  }
  return driver.lowerCases(helper.body, scope);
}

function createSingleExitHelperLowerer(
  driver: IntentBranchDriver,
): (node: ts.CallExpression, env: Environment) => string | undefined {
  return (node: ts.CallExpression, env: Environment): string | undefined => {
    const helper = resolveIntentHelperTarget(node, env);
    if (helper === undefined) {
      return undefined;
    }
    const rows = lowerIntentHelperBranches(node, helper, { env, driver });
    const [sole] = rows;
    if (rows.length !== 1 || sole === undefined || sole.guard !== undefined) {
      return fail(node, "expected helper returning a single exit intent here");
    }
    return sole.value;
  };
}

function renderGuardedReduction(rows: readonly LoweredBranch[]): string {
  const results = rows.map((row) => {
    const patch: Record<string, Expr> = JSON.parse(row.value);
    return { guard: row.guard, patch };
  });
  const keys = new Set(results.flatMap((result) => Object.keys(result.patch)));
  const compute: Record<string, Expr> = {};
  for (const key of keys) {
    const current: Expr = { op: "state", path: [key] };
    let value: Expr = current;
    for (const result of results.toReversed()) {
      const next = result.patch[key] ?? current;
      if (result.guard) {
        value = { op: "if", cond: result.guard, whenTrue: next, whenFalse: value };
      } else {
        value = next;
      }
    }
    compute[key] = value;
  }
  return `{},{compute:${JSON.stringify(compute)}}`;
}

export type { IntentBranchDriver, LoweredBranch };
export {
  createSingleExitHelperLowerer,
  lowerIntentHelperBranches,
  renderGuardedReduction,
  resolveIntentHelperTarget,
};
