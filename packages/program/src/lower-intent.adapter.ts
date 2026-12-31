import ts from "typescript";
import type { Environment } from "./helper-scope.adapter.ts";
import {
  expression,
  fail,
  isReferenceChain,
  literal,
  portName,
  properties,
  reference,
  unwrap,
} from "./lower-expression.adapter.ts";
import {
  cleanupOptionsSuffix,
  type IntentCall,
  lowerDelayCall,
  lowerMenuCall,
  lowerWaitForCall,
  type WaitMenuDriver,
} from "./lower-wait-menu.adapter.ts";

function resolveSdkCallee(node: ts.Expression, rawCallee: string, env: Environment): string {
  if (ts.isIdentifier(node)) {
    return env.sdkAliases?.get(node.text) ?? rawCallee;
  }
  if (
    ts.isPropertyAccessExpression(node) &&
    ts.isIdentifier(node.expression) &&
    env.sdkNamespaces?.has(node.expression.text) === true
  ) {
    return node.name.text;
  }
  return rawCallee;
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
  if (!ts.isCallExpression(entry) || entry.arguments.length === 0 || entry.arguments.length > 2) {
    return fail(entry);
  }
  const action = reference(entry.expression);
  if (!isDeclaredRequestCall(entry, action, env)) {
    return fail(entry);
  }
  declared(env, "requests", entry.expression);
  const body = payload(entry.arguments[0], env, `${action}.input`);
  const extra = cleanupOptionsSuffix(entry.arguments[1], env);
  return `{action:${action}.key,...(${action}.owner!==undefined && {cap:${action}.owner}),payload:${body}${extra}}`;
}

function replyExpression(raw: ts.Expression, env: Environment): string | undefined {
  const value = unwrap(raw);
  if (ts.isIdentifier(value)) {
    return env.replies.get(value.text);
  }
  if (
    ts.isCallExpression(value) &&
    ts.isPropertyAccessExpression(value.expression) &&
    env.state !== undefined &&
    env.state !== "" &&
    value.expression.expression.getText() === env.state &&
    value.expression.name.text === "awakeable"
  ) {
    return intent(value, env);
  }
  return undefined;
}

function hasDynamicObjectProperties(node: ts.ObjectLiteralExpression): boolean {
  return node.properties.some(
    (prop) =>
      ts.isSpreadAssignment(prop) || (ts.isPropertyAssignment(prop) && ts.isComputedPropertyName(prop.name)),
  );
}

function requestFields(arg: ts.Expression, env: Environment, callee: string): string {
  const node = unwrap(arg);
  if (!ts.isObjectLiteralExpression(node) || hasDynamicObjectProperties(node)) {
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

function request({ node, env, arg, second, callee }: IntentCall): string {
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

function dispositionFor(label: string, call: IntentCall): string {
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

function terminal(call: IntentCall): string {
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

function transfer({ env, arg, sdkCallee, second }: IntentCall): string {
  if (sdkCallee === "emit") {
    declared(env, "emits", arg);
  } else {
    declared(env, "attaches", arg);
  }
  let schema = "{}";
  if (!ts.isStringLiteralLike(arg)) {
    schema = `${reference(arg)}.schema`;
  }
  return `{kind:'${sdkCallee}',port:${portName(arg)},payload:${payload(second, env, schema)}}`;
}

function isContextAwakeableCallee(rawCallee: string, stateName: string | undefined): boolean {
  return stateName !== undefined && stateName !== "" && rawCallee === `${stateName}.awakeable`;
}

function isDeclaredRequestCall(node: ts.CallExpression, callee: string, env: Environment): boolean {
  if (callee.includes(".actions.")) {
    return true;
  }
  const requests = env.signature.get("requests");
  return (
    ts.isIdentifier(node.expression) &&
    requests !== undefined &&
    ts.isArrayLiteralExpression(requests) &&
    requests.elements.some((ref) => ref.getText() === callee)
  );
}

function isBuiltinIntentName(sdkCallee: string, rawCallee: string, stateName: string | undefined): boolean {
  return (
    sdkCallee === "stop" ||
    sdkCallee === "emit" ||
    sdkCallee === "attach" ||
    sdkCallee === "choose" ||
    sdkCallee === "delay" ||
    sdkCallee === "awakeable" ||
    isContextAwakeableCallee(rawCallee, stateName)
  );
}

const WAIT_DRIVER: WaitMenuDriver = {
  declared(env: Environment, options: { readonly kind: string; readonly node: ts.Expression }): void {
    declared(env, options.kind, options.node);
  },
  lowerIntent: intent,
};

function dispatchBuiltinIntent(call: IntentCall): string {
  const { node, env, callee, sdkCallee, second } = call;
  if (isDeclaredRequestCall(node, callee, env)) {
    return request(call);
  }
  if (sdkCallee === "stop") {
    return terminal(call);
  }
  if (sdkCallee === "emit" || sdkCallee === "attach") {
    return transfer(call);
  }
  if (second) {
    if (sdkCallee === "choose") {
      return lowerMenuCall(call, second, WAIT_DRIVER);
    }
    if (sdkCallee === "delay") {
      return lowerDelayCall(call, second, WAIT_DRIVER);
    }
    if (sdkCallee === "awakeable" || isContextAwakeableCallee(callee, env.state)) {
      return lowerWaitForCall(call, second, WAIT_DRIVER);
    }
  }
  return fail(node);
}

function intent(raw: ts.Expression, env: Environment): string {
  const node = unwrap(raw);
  if (!(ts.isCallExpression(node) && isReferenceChain(node.expression))) {
    return fail(node, "return a declared intent");
  }
  const callee = reference(node.expression);
  const sdkCallee = resolveSdkCallee(node.expression, callee, env);
  if (!(isDeclaredRequestCall(node, callee, env) || isBuiltinIntentName(sdkCallee, callee, env.state))) {
    const fromHelper = env.lowerIntentHelper?.(node, env);
    if (fromHelper !== undefined) {
      return fromHelper;
    }
  }
  const [arg, second, extra] = node.arguments;
  if (!arg || extra) {
    return fail(node);
  }
  return dispatchBuiltinIntent({ node, env, arg, callee, sdkCallee, second });
}

export { intent, isBuiltinIntentName, isDeclaredRequestCall, replyExpression, resolveSdkCallee };
