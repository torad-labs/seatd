import ts from "typescript";
import { helperScope, type HelperScope } from "./helper-scope.adapter.ts";
import { lower } from "./lower-branches.adapter.ts";
import { fail, properties, reference } from "./lower-expression.adapter.ts";

function forbidden(node: ts.Node): boolean {
  return (
    ts.isAwaitExpression(node) ||
    ts.isNewExpression(node) ||
    ts.isBinaryExpression(node) ||
    ts.isPostfixUnaryExpression(node) ||
    ts.isPrefixUnaryExpression(node) ||
    ts.isFunctionLike(node)
  );
}
// Constructor callbacks are declaration code, not an escape hatch for side effects.
function constructors(fn: ts.ArrowFunction, pattern: ts.ObjectBindingPattern): void {
  const names = new Set<string>();
  for (const entry of pattern.elements) {
    if (!(ts.isIdentifier(entry.name) && !entry.initializer && !entry.dotDotDotToken)) {
      fail(entry);
    }
    names.add(entry.name.text);
  }
  if ((fn.modifiers?.length ?? 0) > 0 || fn.parameters.length !== 1 || fn.parameters[0]?.initializer) {
    fail(fn);
  }
  function inspect(node: ts.Node): void {
    if (ts.isCallExpression(node)) {
      const callee = reference(node.expression);
      if (!(names.has(callee) || callee.startsWith("expr."))) {
        fail(node);
      }
    } else if (
      ts.isIdentifier(node) &&
      ["Date", "Math", "process", "Bun", "globalThis", "fetch"].includes(node.text)
    ) {
      fail(node);
    } else if (ts.isStatement(node) && !(ts.isReturnStatement(node) || ts.isBlock(node))) {
      fail(node);
    } else if (forbidden(node)) {
      fail(node);
    }
    ts.forEachChild(node, inspect);
  }
  inspect(fn.body);
}
interface Edit {
  start: number;
  end: number;
  value: string;
}
interface Context {
  library: HelperScope;
  helpers: Readonly<Record<string, string>>;
  aliases: Map<string, string>;
  sealed: Set<string>;
  edits: Edit[];
}
function method(call: ts.CallExpression, ctx: Context): string {
  const name = call.expression.getText().split(".").at(-1) ?? "";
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
function collect(source: ts.SourceFile, ctx: Context): void {
  for (const statement of source.statements) {
    if (ts.isImportDeclaration(statement)) {
      const bindings = statement.importClause?.namedBindings;
      if (bindings && ts.isNamedImports(bindings)) {
        for (const entry of bindings.elements) {
          ctx.aliases.set(entry.name.text, entry.propertyName?.text ?? entry.name.text);
        }
      }
    }
  }
  function visit(node: ts.Node): void {
    if (ts.isCallExpression(node) && method(node, ctx) === "spec") {
      collectSpec(node, ctx);
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
}
function replace(ctx: Context, node: ts.ArrowFunction, value: string): void {
  ctx.edits.push({ start: node.getStart(), end: node.end, value });
}
function controller(node: ts.CallExpression, ctx: Context): void {
  const [arg, fn] = node.arguments;
  if (!(arg && fn && ts.isObjectLiteralExpression(arg))) {
    return;
  }
  const signature = properties(arg);
  if (!ts.isArrowFunction(fn)) {
    fail(fn, "expected inline arrow");
  }
  const [parameter] = fn.parameters;
  if (parameter && ts.isObjectBindingPattern(parameter.name) && signature.has("id")) {
    constructors(fn, parameter.name);
    return;
  }
  replace(
    ctx,
    fn,
    lower(fn, { role: "on", library: ctx.library, helpers: ctx.helpers, signature, sealed: ctx.sealed }),
  );
}
function rewrite(node: ts.CallExpression, ctx: Context): boolean {
  const name = method(node, ctx);
  const [arg, fn] = node.arguments;
  const { helpers } = ctx;
  if (name === "spec" && fn && ts.isObjectLiteralExpression(fn)) {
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
    replace(ctx, fn, lower(fn, { role: "reduce", library: ctx.library, helpers }));
    return true;
  }
  if (name === "on" && arg && fn && ts.isObjectLiteralExpression(arg)) {
    controller(node, ctx);
    return true;
  }
  return false;
}
function locate(call: ts.CallExpression, ctx: Context, locations: Map<string, string>): void {
  const name = method(call, ctx);
  const [arg] = call.arguments;
  if (!arg || !["spec", "on", "program", "cluster", "port", "reduce"].includes(name)) return;
  const source = call.getSourceFile();
  const at = source.getLineAndCharacterOfPosition(call.getStart());
  const position = source.fileName + ":" + (at.line + 1) + ":" + (at.character + 1);
  if (ts.isStringLiteralLike(arg)) locations.set(arg.text, position);
  if (
    name === "on" &&
    ts.isObjectLiteralExpression(arg) &&
    arg.properties.every((p) => ts.isPropertyAssignment(p) || ts.isShorthandPropertyAssignment(p))
  ) {
    const when = properties(arg).get("when");
    if (when) locations.set(ts.isStringLiteralLike(when) ? when.text : when.getText(), position);
  }
  if (name === "program" || name === "cluster") locations.set("", position);
}
/** Replace executable arrows with data before bundling the local declaration. */
function lowerSource(
  file: string,
  options: {
    library?: HelperScope;
    locations?: Map<string, string>;
    text: string;
    helpers: Readonly<Record<string, string>>;
  },
): string {
  const { text, helpers } = options;
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const ctx: Context = {
    library: options.library ?? helperScope(() => undefined),
    helpers,
    aliases: new Map(),
    sealed: new Set(),
    edits: [],
  };
  collect(source, ctx);
  function visit(node: ts.Node): void {
    if (ts.isCallExpression(node) && options.locations) locate(node, ctx, options.locations);
    if (ts.isCallExpression(node) && rewrite(node, ctx)) {
      return;
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  let result = text;
  for (const edit of ctx.edits.toReversed()) {
    result = `${result.slice(0, edit.start)}${edit.value}${result.slice(edit.end)}`;
  }
  return result;
}

export { lowerSource };
