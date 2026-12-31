import ts from "typescript";
import type { Expr } from "./expr.policy.ts";
import type { Environment } from "./helper-scope.adapter.ts";
import { BATCH_ENVELOPE_VERSION, PROPOSAL_ENVELOPE_VERSION } from "./proposal.ts";

interface LowerCallbacks {
  expression(node: ts.Expression, env: Environment): Expr;
  fields(node: ts.Expression, env: Environment): Record<string, Expr>;
  properties(node: ts.Expression): Map<string, ts.Expression>;
  literal(node: ts.Expression | undefined, at: ts.Node): string;
  reference(node: ts.Expression): string;
  unwrap(node: ts.Expression): ts.Expression;
  fail(node: ts.Node, message?: string): never;
}

const PROPOSAL_HELPERS: ReadonlySet<string> = new Set(["instantiate", "tsProposal", "batchFrom"]);
const BATCH_COMPLETION_KEYS: ReadonlySet<string> = new Set([
  "maxReplacements",
  "minimumSuccesses",
  "stopAfterSuccesses",
  "shouldPreemptOnStop",
]);

function resolveSdkProposalHelper(callee: ts.Expression, env: Environment): string | undefined {
  if (ts.isIdentifier(callee)) {
    const resolved = env.sdkAliases?.get(callee.text);
    if (resolved !== undefined && PROPOSAL_HELPERS.has(resolved)) {
      return resolved;
    }
    if (!env.sdkAliases && PROPOSAL_HELPERS.has(callee.text)) {
      return callee.text;
    }
    return undefined;
  }
  if (
    ts.isPropertyAccessExpression(callee) &&
    ts.isIdentifier(callee.expression) &&
    env.sdkNamespaces?.has(callee.expression.text) === true &&
    PROPOSAL_HELPERS.has(callee.name.text)
  ) {
    return callee.name.text;
  }
  return undefined;
}

function isRuntimeBound(raw: ts.Expression, env: Environment, callbacks: LowerCallbacks): boolean {
  const node = callbacks.unwrap(raw);
  if (
    ts.isStringLiteralLike(node) ||
    ts.isTemplateExpression(node) ||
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
    envelopeFields.initial = callbacks.expression(overridesArg, env);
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
    extraFields.initial = callbacks.expression(initialNode, env);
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

function lowerBatchCompletionOption(
  completionNode: ts.Expression,
  env: Environment,
  callbacks: LowerCallbacks,
): Expr {
  const unwrapped = callbacks.unwrap(completionNode);
  if (ts.isObjectLiteralExpression(unwrapped)) {
    const completionProps = callbacks.properties(unwrapped);
    for (const key of completionProps.keys()) {
      if (!BATCH_COMPLETION_KEYS.has(key)) {
        return callbacks.fail(completionNode, `unsupported batchFrom completion option ${key}`);
      }
    }
  }
  return callbacks.expression(completionNode, env);
}

function lowerBatchFromCall(node: ts.CallExpression, env: Environment, callbacks: LowerCallbacks): Expr {
  const [entriesArg, optionsArg, extra] = node.arguments;
  if (!(entriesArg && optionsArg) || extra) {
    return callbacks.fail(node, "batchFrom expects (entries, options)");
  }
  const opts = callbacks.properties(optionsArg);
  for (const key of opts.keys()) {
    if (!["capacity", "maxActions", "idPrefix", "completion"].includes(key)) {
      return callbacks.fail(optionsArg, `unsupported batchFrom option ${key}`);
    }
  }
  const capacityNode = opts.get("capacity");
  if (capacityNode === undefined) {
    return callbacks.fail(optionsArg, "batchFrom requires options.capacity");
  }
  const envelopeFields: Record<string, Expr> = {
    seatdBatch: { op: "lit", value: BATCH_ENVELOPE_VERSION },
    entries: callbacks.expression(entriesArg, env),
    capacity: callbacks.expression(capacityNode, env),
  };
  const maxActionsNode = opts.get("maxActions");
  if (maxActionsNode !== undefined) {
    envelopeFields.maxActions = callbacks.expression(maxActionsNode, env);
  }
  const idPrefixNode = opts.get("idPrefix");
  if (idPrefixNode !== undefined) {
    envelopeFields.idPrefix = callbacks.expression(idPrefixNode, env);
  }
  const completionNode = opts.get("completion");
  if (completionNode !== undefined) {
    envelopeFields.completion = lowerBatchCompletionOption(completionNode, env, callbacks);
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
  if (helperName === "batchFrom") {
    return lowerBatchFromCall(node, env, callbacks);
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
