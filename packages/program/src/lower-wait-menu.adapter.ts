import ts from "typescript";
import type { Environment } from "./helper-scope.adapter.ts";
import { fail, literal, portName, properties, reference, unwrap } from "./lower-expression.adapter.ts";

interface IntentCall {
  readonly node: ts.CallExpression;
  readonly env: Environment;
  readonly arg: ts.Expression;
  readonly callee: string;
  readonly sdkCallee: string;
  readonly second: ts.Expression | undefined;
}

interface WaitMenuDriver {
  declared(env: Environment, options: { readonly kind: string; readonly node: ts.Expression }): void;
  lowerIntent(node: ts.Expression, env: Environment): string;
}

const DURATION_PATTERN = /^(?<amount>[1-9]\d*)(?<unit>ms|s|m|h)$/u;
const SECOND_MS = 1000;
const MINUTE_MS = 60_000;
const HOUR_MS = 3_600_000;
const DURATION_UNITS = new Map<string, number>([
  ["ms", 1],
  ["s", SECOND_MS],
  ["m", MINUTE_MS],
  ["h", HOUR_MS],
]);

function parseDurationMs(node: ts.Expression): number {
  const unwrapped = unwrap(node);
  if (ts.isNumericLiteral(unwrapped)) {
    return Number(unwrapped.text);
  }
  const match = DURATION_PATTERN.exec(literal(unwrapped, node))?.groups;
  const factor = DURATION_UNITS.get(match?.unit ?? "");
  if (factor === undefined || match === undefined) {
    return fail(node, "expected positive duration (ms, s, m or h)");
  }
  return Number(match.amount) * factor;
}

function expiryAction(env: Environment, name: string): ts.Expression | undefined {
  const requests = env.signature.get("requests");
  if (requests && ts.isArrayLiteralExpression(requests)) {
    return requests.elements.find((requestRef) => requestRef.getText().endsWith(`.actions.${name}`));
  }
  return undefined;
}

function validateMenuContextReads(
  context: ts.ArrayLiteralExpression,
  names: string[],
  env: Environment,
): void {
  if (env.hasExplicitReads === false) {
    if (names.some((key) => env.sealed.has(key))) {
      fail(context, "undeclared or sealed state read");
    }
    for (const key of names) {
      env.reads.add(key);
    }
    return;
  }
  if (names.some((key) => !env.reads.has(key))) {
    fail(context, "undeclared menu read");
  }
}

function isMovePortOffer(
  context: ts.Expression | undefined,
  choices: ts.Expression | undefined,
  options: { readonly env: Environment; readonly optCount: number },
): boolean {
  return Boolean(
    context &&
      choices &&
      ts.isIdentifier(context) &&
      context.text === options.env.event &&
      ts.isPropertyAccessExpression(choices) &&
      choices.expression.getText() === context.text &&
      choices.name.text === "moves" &&
      options.optCount === 2,
  );
}

function lowerMenuCall(call: IntentCall, optionsNode: ts.Expression, driver: WaitMenuDriver): string {
  const { node, env, arg } = call;
  driver.declared(env, { kind: "chooses", node: arg });
  const opts = properties(optionsNode);
  const context = opts.get("context");
  const choices = opts.get("options");
  if (isMovePortOffer(context, choices, { env, optCount: opts.size })) {
    return `${reference(arg)}.offer()`;
  }
  if (!(context && ts.isArrayLiteralExpression(context) && choices)) {
    return fail(node);
  }
  const names = context.elements.map((entry) => literal(entry, node));
  validateMenuContextReads(context, names, env);
  const entries = [...properties(choices)].map(
    ([key, value]) => `${JSON.stringify(key)}:${driver.lowerIntent(value, env)}`,
  );
  const fallback = opts.get("defaultOption");
  let suffix = "";
  if (fallback) {
    suffix = `,defaultOption:${JSON.stringify(literal(fallback, node))}`;
  }
  return `{kind:'choose',port:${portName(arg)},context:${JSON.stringify(names)},options:{${entries.join(",")}}${suffix}}`;
}

function lowerWaitForCall(call: IntentCall, configNode: ts.Expression, driver: WaitMenuDriver): string {
  const { node, env, arg } = call;
  driver.declared(env, { kind: "wakes", node: arg });
  const options = properties(configNode);
  const timeout = options.get("deadlineMs") ?? options.get("deadline");
  const expire = options.get("onExpire");
  if (!(timeout && expire && options.size === 2)) {
    return fail(node);
  }
  const ms = parseDurationMs(timeout);
  if (!Number.isSafeInteger(ms) || ms <= 0) {
    return fail(timeout, "expected finite positive deadline");
  }
  let route: string;
  if (ts.isStringLiteralLike(expire)) {
    const action = expiryAction(env, expire.text);
    if (action) {
      const ref = reference(action);
      route = `{kind:'request',action:${ref}.key,cap:${ref}.owner,reads:{}}`;
    } else {
      driver.declared(env, { kind: "emits", node: expire });
      route = `{kind:'emit',port:${JSON.stringify(expire.text)}}`;
    }
  } else {
    route = driver.lowerIntent(expire, env);
  }
  return `{kind:'awakeable',port:${portName(arg)},deadlineMs:${ms},onExpire:${route}}`;
}

function lowerDelayCall(call: IntentCall, continuationNode: ts.Expression, driver: WaitMenuDriver): string {
  const ms = parseDurationMs(call.arg);
  if (!Number.isSafeInteger(ms) || ms <= 0) {
    return fail(call.arg, "expected finite positive delay");
  }
  const continuation = driver.lowerIntent(continuationNode, call.env);
  return `{kind:'awakeable',isTimer:true,port:'check.timer',deadlineMs:${ms},onExpire:${continuation}}`;
}

function recordCleanupReadMap(node: ts.Expression, env: Environment): Record<string, string> {
  const mapping: Record<string, string> = {};
  for (const [target, sourceNode] of properties(node)) {
    const stateKey = literal(sourceNode, node);
    if (env.sealed.has(stateKey) || (env.hasExplicitReads !== false && !env.reads.has(stateKey))) {
      fail(sourceNode, "undeclared or sealed state read");
    }
    env.reads.add(stateKey);
    mapping[target] = stateKey;
  }
  return mapping;
}

function cleanupOptionsSuffix(optionsNode: ts.Expression | undefined, env: Environment): string {
  if (!optionsNode) {
    return "";
  }
  const opts = properties(optionsNode);
  for (const key of opts.keys()) {
    if (key !== "reads" && key !== "lateReads") {
      return fail(optionsNode, "unsupported cleanup options");
    }
  }
  let suffix = "";
  const readsNode = opts.get("reads");
  if (readsNode) {
    suffix += `,reads:${JSON.stringify(recordCleanupReadMap(readsNode, env))}`;
  }
  const lateReadsNode = opts.get("lateReads");
  if (lateReadsNode) {
    suffix += `,lateReads:${JSON.stringify(recordCleanupReadMap(lateReadsNode, env))}`;
  }
  return suffix;
}

export type { IntentCall, WaitMenuDriver };
export { cleanupOptionsSuffix, lowerDelayCall, lowerMenuCall, lowerWaitForCall };
