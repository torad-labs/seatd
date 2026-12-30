import ts from "typescript";
import type { Expr } from "./expr.policy.ts";
import type { Environment } from "./helper-scope.adapter.ts";
import { PROPOSAL_ENVELOPE_VERSION } from "./proposal.ts";

interface LowerCallbacks {
  expression(node: ts.Expression, env: Environment): Expr;
  fields(node: ts.Expression, env: Environment): Record<string, Expr>;
  properties(node: ts.Expression): Map<string, ts.Expression>;
  literal(node: ts.Expression | undefined, at: ts.Node): string;
  reference(node: ts.Expression): string;
  unwrap(node: ts.Expression): ts.Expression;
  fail(node: ts.Node, message?: string): never;
}

function resolveSdkProposalHelper(callee: ts.Expression, env: Environment): string | undefined {
  if (ts.isIdentifier(callee)) {
    const resolved = env.sdkAliases?.get(callee.text);
    if (resolved === "instantiate" || resolved === "tsProposal") {
      return resolved;
    }
    if (!env.sdkAliases && (callee.text === "instantiate" || callee.text === "tsProposal")) {
      return callee.text;
    }
    return undefined;
  }
  if (
    ts.isPropertyAccessExpression(callee) &&
    ts.isIdentifier(callee.expression) &&
    env.sdkNamespaces?.has(callee.expression.text) === true &&
    (callee.name.text === "instantiate" || callee.name.text === "tsProposal")
  ) {
    return callee.name.text;
  }
  return undefined;
}

function isRuntimeBound(raw: ts.Expression, env: Environment, callbacks: LowerCallbacks): boolean {
  const node = callbacks.unwrap(raw);
  if (
    ts.isStringLiteralLike(node) ||
    ts.isNumericLiteral(node) ||
    node.kind === ts.SyntaxKind.TrueKeyword ||
    node.kind === ts.SyntaxKind.FalseKeyword ||
    node.kind === ts.SyntaxKind.NullKeyword ||
    ts.isObjectLiteralExpression(node) ||
    ts.isArrayLiteralExpression(node) ||
    ts.isConditionalExpression(node) ||
    ts.isBinaryExpression(node)
  ) {
    return true;
  }
  if (ts.isIdentifier(node) || ts.isPropertyAccessExpression(node)) {
    const root = callbacks.reference(node).split(".")[0] ?? "";
    return env.locals.has(root) || root === env.event || root === env.state;
  }
  if (ts.isCallExpression(node)) {
    return resolveSdkProposalHelper(node.expression, env) !== undefined;
  }
  return false;
}

function lowerInstantiateCall(node: ts.CallExpression, env: Environment, callbacks: LowerCallbacks): Expr {
  const [templateArg, overridesArg, extra] = node.arguments;
  if (!templateArg || extra) {
    return callbacks.fail(node, "instantiate expects (template, initialOverrides?)");
  }
  let templateExpr: Expr;
  if (isRuntimeBound(templateArg, env, callbacks) || !env.inspectCapture || !env.staticProposals) {
    templateExpr = {
      op: "concat",
      left: { op: "lit", value: "" },
      right: callbacks.expression(templateArg, env),
    };
  } else {
    env.inspectCapture(templateArg);
    const placeholder = `__SEATD_STATIC_PROPOSAL_${crypto.randomUUID()}__`;
    env.staticProposals.set(JSON.stringify(placeholder), `__seatdSerialize(${templateArg.getText()})`);
    templateExpr = { op: "lit", value: placeholder };
  }
  const envelopeFields: Record<string, Expr> = {
    seatdProposal: { op: "lit", value: PROPOSAL_ENVELOPE_VERSION },
    templateJson: templateExpr,
  };
  if (overridesArg !== undefined) {
    envelopeFields.initial = { op: "object", fields: callbacks.fields(overridesArg, env) };
  }
  return { op: "json", target: { op: "object", fields: envelopeFields } };
}

function readTsProposalKind(
  opts: ReadonlyMap<string, ts.Expression>,
  optionsArg: ts.Expression,
  callbacks: LowerCallbacks,
): boolean {
  const kindNode = opts.get("kind");
  if (kindNode === undefined) {
    return false;
  }
  const kindText = callbacks.literal(kindNode, optionsArg);
  if (kindText !== "file" && kindText !== "inline") {
    return callbacks.fail(kindNode, 'expected tsProposal kind "file" or "inline"');
  }
  return kindText === "inline";
}

function parseTsProposalOptions(
  optionsArg: ts.Expression,
  env: Environment,
  callbacks: LowerCallbacks,
): { readonly isInline: boolean; readonly extraFields: Record<string, Expr> } {
  const opts = callbacks.properties(optionsArg);
  for (const key of opts.keys()) {
    if (!["kind", "cwd", "initial", "batch"].includes(key)) {
      return callbacks.fail(optionsArg, `unsupported tsProposal option ${key}`);
    }
  }
  const isInline = readTsProposalKind(opts, optionsArg, callbacks);
  const extraFields: Record<string, Expr> = {};
  const cwdNode = opts.get("cwd");
  if (cwdNode !== undefined) {
    extraFields.cwd = callbacks.expression(cwdNode, env);
  }
  const initialNode = opts.get("initial");
  if (initialNode !== undefined) {
    extraFields.initial = { op: "object", fields: callbacks.fields(initialNode, env) };
  }
  const batchNode = opts.get("batch");
  if (batchNode !== undefined) {
    extraFields.batch = callbacks.expression(batchNode, env);
  }
  return { isInline, extraFields };
}

function resolveTsProposalOptions(
  optionsArg: ts.Expression | undefined,
  env: Environment,
  callbacks: LowerCallbacks,
): { readonly isInline: boolean; readonly extraFields: Record<string, Expr> } {
  if (optionsArg === undefined) {
    return { isInline: false, extraFields: {} };
  }
  return parseTsProposalOptions(optionsArg, env, callbacks);
}

function lowerTsProposalCall(node: ts.CallExpression, env: Environment, callbacks: LowerCallbacks): Expr {
  const [sourceArg, optionsArg, extra] = node.arguments;
  if (!sourceArg || extra) {
    return callbacks.fail(node, "tsProposal expects (pathOrCode, options?)");
  }
  const sourceExpr = callbacks.expression(sourceArg, env);
  const parsedOpts = resolveTsProposalOptions(optionsArg, env, callbacks);
  const envelopeFields: Record<string, Expr> = {
    seatdProposal: { op: "lit", value: PROPOSAL_ENVELOPE_VERSION },
    ...parsedOpts.extraFields,
  };
  if (parsedOpts.isInline) {
    envelopeFields.typescript = sourceExpr;
  } else {
    envelopeFields.proposalPath = sourceExpr;
  }
  return { op: "json", target: { op: "object", fields: envelopeFields } };
}

function lowerProposalCall(
  node: ts.CallExpression,
  env: Environment,
  callbacks: LowerCallbacks,
): Expr | undefined {
  if (node.questionDotToken) {
    return undefined;
  }
  if (
    ts.isPropertyAccessExpression(node.expression) &&
    ts.isIdentifier(node.expression.expression) &&
    node.expression.expression.text === "JSON" &&
    node.expression.name.text === "stringify" &&
    !env.locals.has("JSON") &&
    env.event !== "JSON" &&
    env.state !== "JSON"
  ) {
    const [targetArg, replacerArg] = node.arguments;
    if (!targetArg || replacerArg) {
      return callbacks.fail(node, "JSON.stringify in rules accepts exactly one value");
    }
    return { op: "json", target: callbacks.expression(targetArg, env) };
  }
  const helperName = resolveSdkProposalHelper(node.expression, env);
  if (helperName === "instantiate") {
    return lowerInstantiateCall(node, env, callbacks);
  }
  if (helperName === "tsProposal") {
    return lowerTsProposalCall(node, env, callbacks);
  }
  return undefined;
}

function injectStaticProposals(rendered: string, staticProposals: ReadonlyMap<string, string>): string {
  let output = rendered;
  for (const [quotedPlaceholder, jsCall] of staticProposals) {
    output = output.replaceAll(quotedPlaceholder, jsCall);
  }
  return output;
}

export { injectStaticProposals, lowerProposalCall };
