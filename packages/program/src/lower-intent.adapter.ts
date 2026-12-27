import ts from "typescript";
import {
  type Environment,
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
  const body = payload(arg, env, `${callee}.input`);
  return `{kind:'request',action:${callee}.key,cap:${callee}.owner,reads:{},payload:${body}${suffix}}`;
}
function dispositionFor(label: string, call: Call): string {
  if (["incomplete", "failed", "not-ready"].includes(label)) {
    return "failure";
  }
  if (["success", "failure", "graduated", "exhausted"].includes(label)) {
    return label;
  }
  const list = call.env.signature.get("stops");
  if (list && ts.isArrayLiteralExpression(list)) {
    const [first] = list.elements;
    if (first && literal(first, call.node) === label) {
      return "success";
    }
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
function waitFor({ node, env, arg }: Call, config: ts.Expression): string {
  declared(env, "wakes", arg);
  const options = properties(config);
  const timeout = options.get("deadlineMs");
  const expire = options.get("onExpire");
  if (!(timeout && ts.isNumericLiteral(timeout) && expire)) {
    return fail(node);
  }
  return `{kind:'awakeable',port:${portName(arg)},deadlineMs:${Number(timeout.text)},onExpire:${intent(expire, env)}}`;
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
  if (callee.includes(".actions.")) {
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

export { intent };
