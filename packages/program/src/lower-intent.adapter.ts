import ts from "typescript";
import type { Environment } from "./helper-scope.adapter.ts";
import {
  expression,
  fail,
  literal,
  portName,
  properties,
  reference,
  unwrap,
} from "./lower-expression.adapter.ts";

interface Call {
  node: ts.CallExpression;
  env: Environment;
  arg: ts.Expression;
  callee: string;
  second: ts.Expression | undefined;
}
function payload(valueNode: ts.Expression | undefined, env: Environment, schema: string): string {
  if (!valueNode) {
    return "{}";
  }
  const value = expression(valueNode, env);
  if (value.op === "object") {
    return JSON.stringify(value.fields);
  }
  return `Object.fromEntries(Object.keys(${schema}).map(key=>[key,{op:'get',target:${JSON.stringify(value)},key}]))`;
}
function declared(env: Environment, kind: string, node: ts.Expression): void {
  const list = env.signature.get(kind);
  if (
    !(
      list &&
      ts.isArrayLiteralExpression(list) &&
      list.elements.some(
        (entry) =>
          entry.getText() === node.getText() ||
          (ts.isStringLiteralLike(node) && ts.isStringLiteralLike(entry) && entry.text === node.text),
      )
    )
  ) {
    fail(node, `undeclared ${kind}`);
  }
}

function cleanup(entry: ts.Expression, env: Environment): string {
  if (!ts.isCallExpression(entry) || entry.arguments.length !== 1) {
    return fail(entry);
  }
  const action = reference(entry.expression);
  if (!action.includes(".actions.")) {
    return fail(entry);
  }
  declared(env, "requests", entry.expression);
  const body = payload(entry.arguments[0], env, `${action}.input`);
  return `{action:${action}.key,cap:${action}.owner,payload:${body}}`;
}
function replyExpression(raw: ts.Expression, env: Environment): string | undefined {
  const value = unwrap(raw);
  if (ts.isIdentifier(value)) {
    return env.replies.get(value.text);
  }
  if (
    ts.isCallExpression(value) &&
    ts.isPropertyAccessExpression(value.expression) &&
    value.expression.expression.getText() === env.state &&
    value.expression.name.text === "awakeable"
  ) {
    return intent(value, env);
  }
}
function requestFields(arg: ts.Expression, env: Environment, callee: string): string {
  const node = unwrap(arg);
  if (!ts.isObjectLiteralExpression(node)) {
    return `payload:${payload(arg, env, `${callee}.input`)}`;
  }
  const fields: Record<string, ReturnType<typeof expression>> = {};
  let reply = "";
  for (const [key, value] of properties(node)) {
    const wake = replyExpression(value, env);
    if (wake === undefined) {
      fields[key] = expression(value, env);
    } else {
      if (reply) {
        return fail(value, "a submission has one return port");
      }
      if (!callee.includes(".actions.")) {
        return fail(value, "Reply wake requires a bound action");
      }
      const [owner, action] = callee.split(".actions.");
      const op = `${owner}.operations[${JSON.stringify(action)}]`;
      const accepted = `${op}.success??Object.keys(${op}.outcomes)[0]`;
      reply = `,reply:{field:${JSON.stringify(key)},wake:${wake},accepted:${accepted}}`;
    }
  }
  return `payload:${JSON.stringify(fields)}${reply}`;
}
function request({ node, env, arg, second, callee }: Call): string {
  declared(env, "requests", node.expression);
  let suffix = "";
  if (second) {
    const options = properties(second);
    const cleanups = options.get("onExit");
    if (options.size > 0 && (!cleanups || options.size !== 1)) {
      fail(node, "unsupported request options");
    }
    if (cleanups) {
      if (!ts.isArrayLiteralExpression(cleanups)) {
        return fail(cleanups);
      }
      const duties = cleanups.elements.map((entry) => cleanup(entry, env));
      suffix = `,onExit:[${duties.join(",")}]`;
    }
  }
  const body = requestFields(arg, env, callee);
  return `{kind:'request',action:${callee}.key,...(${callee}.isCallerAction===true && {caller:true}),...(${callee}.owner!==undefined && {cap:${callee}.owner}),reads:{},${body}${suffix}}`;
}
function dispositionFor(label: string, call: Call): string {
  if (["success", "failure", "graduated", "exhausted"].includes(label)) {
    return label;
  }
  const list = call.env.signature.get("successStops");
  if (
    list &&
    ts.isArrayLiteralExpression(list) &&
    list.elements.some((entry) => literal(entry, call.node) === label)
  ) {
    return "success";
  }
  return "failure";
}
function terminal(call: Call): string {
  const { env, arg, second, node } = call;
  declared(env, "stops", arg);
  const label = literal(arg, node);
  const disposition = dispositionFor(label, call);
  return JSON.stringify({
    kind: "stop",
    disposition,
    ...(label !== disposition && { label }),
    ...(second && { evidence: expression(second, env) }),
  });
}
function transfer({ env, arg, callee, second }: Call): string {
  if (callee === "emit") {
    declared(env, "emits", arg);
  } else {
    declared(env, "attaches", arg);
  }
  let schema = "{}";
  if (!ts.isStringLiteralLike(arg)) {
    schema = `${reference(arg)}.schema`;
  }
  return `{kind:'${callee}',port:${portName(arg)},payload:${payload(second, env, schema)}}`;
}
function menu({ node, env, arg }: Call, options: ts.Expression): string {
  declared(env, "chooses", arg);
  const opts = properties(options);
  const context = opts.get("context");
  const choices = opts.get("options");
  if (
    context &&
    choices &&
    ts.isIdentifier(context) &&
    context.text === env.event &&
    ts.isPropertyAccessExpression(choices) &&
    choices.expression.getText() === context.text &&
    choices.name.text === "moves" &&
    opts.size === 2
  ) {
    return `${reference(arg)}.offer()`;
  }
  if (!(context && ts.isArrayLiteralExpression(context) && choices)) {
    return fail(node);
  }
  const names = context.elements.map((entry) => literal(entry, node));
  if (names.some((key) => !env.reads.has(key))) {
    fail(context, "undeclared menu read");
  }
  const entries = [...properties(choices)].map(
    ([key, value]) => `${JSON.stringify(key)}:${intent(value, env)}`,
  );

  const fallback = opts.get("defaultOption");
  let suffix = "";
  if (fallback) {
    suffix = `,defaultOption:${JSON.stringify(literal(fallback, node))}`;
  }
  return `{kind:'choose',port:${portName(arg)},context:${JSON.stringify(names)},options:{${entries.join(",")}}${suffix}}`;
}
const duration = /^(?<amount>[1-9]\d*)(?<unit>ms|s|m|h)$/u;
const SECOND_MS = 1000;
const MINUTE_MS = 60_000;
const HOUR_MS = 3_600_000;
const units = new Map([
  ["ms", 1],
  ["s", SECOND_MS],
  ["m", MINUTE_MS],
  ["h", HOUR_MS],
]);
function deadline(node: ts.Expression): number {
  if (ts.isNumericLiteral(node)) {
    return Number(node.text);
  }
  const match = duration.exec(literal(node, node))?.groups;
  const factor = units.get(match?.unit ?? "");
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
}
function waitFor({ node, env, arg }: Call, config: ts.Expression): string {
  declared(env, "wakes", arg);
  const options = properties(config);
  const timeout = options.get("deadlineMs") ?? options.get("deadline");
  const expire = options.get("onExpire");
  if (!(timeout && expire && options.size === 2)) {
    return fail(node);
  }

  const ms = deadline(timeout);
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
      declared(env, "emits", expire);
      route = `{kind:'emit',port:${JSON.stringify(expire.text)}}`;
    }
  } else {
    route = intent(expire, env);
  }
  return `{kind:'awakeable',port:${portName(arg)},deadlineMs:${ms},onExpire:${route}}`;
}
function intent(raw: ts.Expression, env: Environment): string {
  const node = unwrap(raw);
  if (!ts.isCallExpression(node)) {
    return fail(node, "return a declared intent");
  }
  const callee = reference(node.expression);
  const [arg, second, extra] = node.arguments;
  if (!arg || extra) {
    return fail(node);
  }
  const call = { node, env, arg, callee, second };
  const requests = env.signature.get("requests");
  if (
    callee.includes(".actions.") ||
    (ts.isIdentifier(node.expression) &&
      requests &&
      ts.isArrayLiteralExpression(requests) &&
      requests.elements.some((ref) => ref.getText() === callee))
  ) {
    return request(call);
  }
  if (callee === "stop") {
    return terminal(call);
  }
  if (callee === "emit" || callee === "attach") {
    return transfer(call);
  }
  if (callee === "choose" && second) {
    return menu(call, second);
  }
  if ((callee === "awakeable" || callee === `${env.state}.awakeable`) && second) {
    return waitFor(call, second);
  }
  return fail(node);
}

export { intent, replyExpression };
