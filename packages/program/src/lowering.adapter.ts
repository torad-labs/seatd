import ts from "typescript";
import type { ConstructorScope } from "./constructor-scope.adapter.ts";
import { constructors, inspectStaticCapture } from "./constructors.adapter.ts";
import { compareKey } from "./field-schema.policy.ts";
import type { HelperScope } from "./helper-scope.adapter.ts";
import { lower } from "./lower-branches.adapter.ts";
import { fail, properties } from "./lower-expression.adapter.ts";
import { signatureOf } from "./signature.adapter.ts";
import { type LocationEdit, locateDeclarationCall } from "./source-locations.adapter.ts";

type Edit = LocationEdit;
interface Context {
  scope: ConstructorScope;
  isModule: boolean;
  readonly marker: string | undefined;
  namespaces: Set<string>;
  library: HelperScope;
  helpers: Readonly<Record<string, string>>;
  aliases: Map<string, string>;
  sealed: Set<string>;
  edits: Edit[];
}
function method(call: ts.CallExpression, ctx: Context): string {
  const callee = call.expression;
  if (ctx.isModule) {
    // Supplied bundles own their callbacks. Only SDK imports identify declarations.
    if (ts.isIdentifier(callee)) {
      return ctx.aliases.get(callee.text) ?? "";
    }
    if (ts.isPropertyAccessExpression(callee) && ctx.namespaces.has(callee.expression.getText())) {
      return callee.name.text;
    }
    return "";
  }
  const name = callee.getText().split(".").at(-1) ?? "";
  return ctx.aliases.get(name) ?? name;
}
function collectSpec(call: ts.CallExpression, ctx: Context): void {
  const [label, definition] = call.arguments;
  if (label && ts.isStringLiteralLike(label)) {
    ctx.sealed.add(label.text);
  }
  if (!(definition && ts.isObjectLiteralExpression(definition))) {
    return;
  }
  const state = properties(definition).get("state");
  if (state && ts.isObjectLiteralExpression(state)) {
    for (const key of properties(state).keys()) {
      ctx.sealed.add(key);
    }
  }
}
const SDK_IMPORT = /^@seatd\/program(?:\/|$)/u;
function collectImport(statement: ts.ImportDeclaration, ctx: Context): void {
  if (
    ctx.isModule &&
    !(ts.isStringLiteral(statement.moduleSpecifier) && SDK_IMPORT.test(statement.moduleSpecifier.text))
  ) {
    return;
  }
  const bindings = statement.importClause?.namedBindings;
  if (!bindings || statement.importClause?.isTypeOnly === true) {
    return;
  }
  if (ts.isNamespaceImport(bindings)) {
    ctx.namespaces.add(bindings.name.text);
  } else {
    for (const entry of bindings.elements) {
      if (!entry.isTypeOnly) {
        ctx.aliases.set(entry.name.text, entry.propertyName?.text ?? entry.name.text);
      }
    }
  }
}
function collect(source: ts.SourceFile, ctx: Context): void {
  for (const statement of source.statements) {
    if (ts.isImportDeclaration(statement)) {
      collectImport(statement, ctx);
    }
  }
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && ["spec", "monitor"].includes(method(node, ctx))) {
      collectSpec(node, ctx);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
}
function replace(ctx: Context, node: ts.ArrowFunction, value: string): void {
  ctx.edits.push({ start: node.getStart(), end: node.end, value });
}
function validateSuccessStops(signature: ReadonlyMap<string, ts.Expression>): void {
  const successes = signature.get("successStops");
  if (!successes) {
    return;
  }
  const stops = signature.get("stops");
  if (!(ts.isArrayLiteralExpression(successes) && stops && ts.isArrayLiteralExpression(stops))) {
    fail(successes, "declare successStops as a subset of stops");
  }
  for (const label of successes.elements) {
    const isListed =
      ts.isStringLiteralLike(label) &&
      !["failure", "exhausted"].includes(label.text) &&
      stops.elements.some((s) => ts.isStringLiteralLike(s) && s.text === label.text);
    if (!isListed) {
      fail(label, "invalid successful terminal");
    }
  }
}
function controller(node: ts.CallExpression, ctx: Context): void {
  const [arg, fn] = node.arguments;
  if (!(arg && fn)) {
    fail(node, "expected a signature and handler");
  }
  if (!ts.isArrowFunction(fn)) {
    fail(fn, "expected inline arrow");
  }
  const [parameter] = fn.parameters;
  let pattern: ts.ObjectBindingPattern | undefined;
  if (parameter && ts.isObjectBindingPattern(parameter.name)) {
    pattern = parameter.name;
  }
  const signature = signatureOf(arg, pattern !== undefined);
  validateSuccessStops(signature);
  if (pattern && signature.has("id")) {
    constructors(fn, pattern, ctx.scope);
    if (ctx.marker !== undefined) {
      replace(ctx, fn, `Object.assign((${fn.getText()}),{${JSON.stringify(ctx.marker)}:true})`);
    }
    return;
  }
  const inferredReads = new Set<string>();
  replace(
    ctx,
    fn,
    lower(fn, {
      role: "on",
      library: ctx.library,
      helpers: ctx.helpers,
      sdkAliases: ctx.aliases,
      sdkNamespaces: ctx.namespaces,
      inspectCapture: (value: ts.Expression): void => inspectStaticCapture(value, ctx.scope),
      signature,
      sealed: ctx.sealed,
      ...(!signature.has("reads") && { inferredReads }),
    }),
  );
  if (!signature.has("reads") && inferredReads.size > 0) {
    const sorted = [...inferredReads].toSorted(compareKey);
    ctx.edits.push(
      { start: arg.getStart(), end: arg.getStart(), value: "({...(" },
      { start: arg.end, end: arg.end, value: `),reads:${JSON.stringify(sorted)}})` },
    );
  }
}
function rewrite(node: ts.CallExpression, ctx: Context): boolean {
  const name = method(node, ctx);
  const [arg, fn] = node.arguments;
  const { helpers } = ctx;
  if ((name === "spec" || name === "monitor") && fn && ts.isObjectLiteralExpression(fn)) {
    function transition(child: ts.Node): void {
      if (ts.isArrowFunction(child)) {
        replace(ctx, child, lower(child, { role: "spec", library: ctx.library, helpers }));
        return;
      }
      ts.forEachChild(child, transition);
    }
    transition(fn);
    return true;
  }
  if (name === "reduce" && arg && fn && ts.isArrowFunction(fn) && !ts.isArrowFunction(arg)) {
    replace(
      ctx,
      fn,
      lower(fn, {
        role: "reduce",
        library: ctx.library,
        helpers,
        sdkAliases: ctx.aliases,
        sdkNamespaces: ctx.namespaces,
        inspectCapture: (value: ts.Expression): void => inspectStaticCapture(value, ctx.scope),
      }),
    );
    return true;
  }
  if (
    name === "on" &&
    arg &&
    fn &&
    (ts.isIdentifier(node.expression) ||
      ctx.namespaces.has(node.expression.getText().split(".")[0] ?? "") ||
      ts.isObjectLiteralExpression(arg))
  ) {
    controller(node, ctx);
    return true;
  }
  return false;
}
/** Replace executable arrows with data before bundling the local declaration. */
function planSource(
  file: string,
  options: {
    scope: ConstructorScope;
    isModule: boolean;
    library: HelperScope;
    locations: Map<string, string>;
    helpers: Readonly<Record<string, string>>;
  },
): (guard: string) => string {
  const { helpers } = options;
  const source = options.scope.source(file);
  const ctx: Context = {
    library: options.library,
    helpers,
    aliases: new Map(),
    namespaces: new Set(),
    scope: options.scope,
    isModule: options.isModule,
    marker: options.locations.get("@tag"),
    sealed: new Set(),
    edits: [],
  };
  collect(source, ctx);
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      locateDeclarationCall(node, method(node, ctx), {
        namespaces: ctx.namespaces,
        edits: ctx.edits,
        locations: options.locations,
      });
      if (rewrite(node, ctx)) {
        return;
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return (guard: string): string => {
    for (const value of options.scope.captures) {
      if (value.getSourceFile() === source) {
        const start = value.getStart();
        ctx.edits.push(
          { start, end: start, value: `${guard}(` },
          { start: value.end, end: value.end, value: ")" },
        );
      }
    }
    let result = source.text;
    for (const edit of ctx.edits.toSorted((left, right) => right.start - left.start)) {
      result = `${result.slice(0, edit.start)}${edit.value}${result.slice(edit.end)}`;
    }
    return result;
  };
}

export { planSource };
