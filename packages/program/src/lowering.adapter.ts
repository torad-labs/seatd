import ts from "typescript";
import { type HelperScope, helperScope } from "./helper-scope.adapter.ts";
import { lower } from "./lower-branches.adapter.ts";
import { fail, properties, reference } from "./lower-expression.adapter.ts";
import { signatureOf } from "./signature.adapter.ts";
import { eventKey } from "./source-locations.adapter.ts";

function forbidden(node: ts.Node): boolean {
  return (
    ts.isAwaitExpression(node) ||
    ts.isDeleteExpression(node) ||
    ts.isTaggedTemplateExpression(node) ||
    ts.isComputedPropertyName(node) ||
    ts.isNewExpression(node) ||
    (ts.isBinaryExpression(node) &&
      node.operatorToken.kind !== ts.SyntaxKind.ExclamationEqualsEqualsToken &&
      node.operatorToken.kind !== ts.SyntaxKind.EqualsEqualsEqualsToken) ||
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
    if (entry.propertyName && ts.isComputedPropertyName(entry.propertyName)) fail(entry);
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
    } else if (
      ts.isStatement(node) &&
      !(ts.isReturnStatement(node) || ts.isBlock(node) || ts.isIfStatement(node))
    ) {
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
  function visit(node: ts.Node): void {
    if (ts.isCallExpression(node) && ["spec", "monitor"].includes(method(node, ctx))) {
      collectSpec(node, ctx);
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
}
function replace(ctx: Context, node: ts.ArrowFunction, value: string): void {
  ctx.edits.push({ start: node.getStart(), end: node.end, value });
}
function validateSuccessStops(signature: ReadonlyMap<string, ts.Expression>): void {
  const successes = signature.get("successStops");
  if (successes) {
    const stops = signature.get("stops");
    if (!(ts.isArrayLiteralExpression(successes) && stops && ts.isArrayLiteralExpression(stops))) {
      fail(successes, "declare successStops as a subset of stops");
    }
    for (const label of successes.elements) {
      if (
        !ts.isStringLiteralLike(label) ||
        ["failure", "exhausted"].includes(label.text) ||
        !stops.elements.some(
          (stopLabel) => ts.isStringLiteralLike(stopLabel) && stopLabel.text === label.text,
        )
      ) {
        fail(label, "invalid successful terminal");
      }
    }
  }
}
function controller(node: ts.CallExpression, ctx: Context): void {
  const [arg, fn] = node.arguments;
  if (!(arg && fn)) return fail(node, "expected a signature and handler");
  const signature = signatureOf(arg);
  validateSuccessStops(signature);
  if (!ts.isArrowFunction(fn)) {
    fail(fn, "expected inline arrow");
  }
  const [parameter] = fn.parameters;
  if (parameter && ts.isObjectBindingPattern(parameter.name) && signature.has("id")) {
    constructors(fn, parameter.name);
    if (ctx.marker)
      replace(ctx, fn, "Object.assign((" + fn.getText() + "),{" + JSON.stringify(ctx.marker) + ":true})");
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
    replace(ctx, fn, lower(fn, { role: "reduce", library: ctx.library, helpers }));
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
function tagDeclaration(
  call: ts.CallExpression,
  ctx: Context,
  {
    name,
    arg,
    tag,
    position,
  }: { name: string; arg: ts.Expression; tag: string | undefined; position: string },
): void {
  const declaration =
    (name === "on" &&
      (ts.isObjectLiteralExpression(arg) ||
        ts.isIdentifier(call.expression) ||
        ctx.namespaces.has(call.expression.getText().split(".")[0] ?? ""))) ||
    name === "reduce";
  if (
    tag !== undefined &&
    tag !== "" &&
    declaration &&
    (name !== "reduce" ||
      ts.isIdentifier(call.expression) ||
      ctx.namespaces.has(call.expression.getText().split(".")[0] ?? ""))
  ) {
    const start = call.getStart();
    ctx.edits.push({ start, end: start, value: "({...(" });
    ctx.edits.push({
      start: call.end,
      end: call.end,
      value: `),${JSON.stringify(tag)}:${JSON.stringify(position)}})`,
    });
  }
}
function locate(call: ts.CallExpression, ctx: Context, locations: Map<string, string>): void {
  const name = method(call, ctx);
  const [arg] = call.arguments;
  if (!(arg && ["spec", "monitor", "on", "program", "cluster", "port", "reduce"].includes(name))) {
    return;
  }
  const source = call.getSourceFile();
  const at = source.getLineAndCharacterOfPosition(call.getStart());
  const position = `${source.fileName}:${at.line + 1}:${at.character + 1}`;
  const tag = locations.get("@tag");
  tagDeclaration(call, ctx, { name, arg, tag, position });
  if (ts.isStringLiteralLike(arg)) {
    locations.set(arg.text, position);
    if (name === "spec" || name === "monitor") {
      locations.set(`@${arg.text}`, position);
    }
  }
  if (name === "on" && ts.isObjectLiteralExpression(arg)) {
    const when = eventKey(arg);
    if (when !== undefined) {
      locations.set(when, position);
    }
  }
  if (name === "program" || name === "cluster") {
    locations.set("", position);
  }
}
/** Replace executable arrows with data before bundling the local declaration. */
function lowerSource(
  file: string,
  options: {
    isModule?: boolean;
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
    namespaces: new Set(),
    isModule: options.isModule ?? false,
    marker: options.locations?.get("@tag"),
    sealed: new Set(),
    edits: [],
  };
  collect(source, ctx);
  function visit(node: ts.Node): void {
    if (ts.isCallExpression(node) && options.locations) {
      locate(node, ctx, options.locations);
    }
    if (ts.isCallExpression(node) && rewrite(node, ctx)) {
      return;
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  let result = text;
  for (const edit of ctx.edits.toSorted((left, right) => right.start - left.start)) {
    result = `${result.slice(0, edit.start)}${edit.value}${result.slice(edit.end)}`;
  }
  return result;
}

export { lowerSource };
