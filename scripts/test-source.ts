// Reads what a TypeScript test source declares, for the judgement of its tests in `test-worth.ts`.

import ts from "typescript";

/** A declaration of a test source: a test, or something tests reach. */
interface Unit {
  readonly name: string;
  readonly file: string;
  readonly line: number;
  readonly isTest: boolean;
  readonly refs: Set<string>;
  readonly given: Set<string>;
  /** The values each assertion expects; none for one that judges something else, such as a state. */
  readonly expected: Set<string>[];
  isAsserting: boolean;
  isCountingCalls: boolean;
  hasEntrance: boolean;
}

interface Source {
  readonly units: readonly Unit[];
  /** The file each imported name comes from, without its extension. */
  readonly imports: ReadonlyMap<string, string>;
}

const EXTENSION = /\.[jt]s$/u;
/** An assertion, or a wait that fails when what it waits for does not come. */
const ASSERTS = /^(?:assert|expect|verify|should|fail$|check|until|waitFor|eventually|poll$)/u;
const EXPECT = /^(?:expect|assert)$/u;
const MATCHER = /^to[A-Z]|^rejects$/u;
const CALLED = /^toHaveBeenCalled/u;
const CALL_COUNT = /(?:calls|callCount|invocations|timesCalled)(?:\.length)?$/iu;
const NUMBER = /^\d+$/u;
const SHELL = /(?:^|\.)\$$/u;
const ROOT_END = /[.(]/u;
/** Values that are in every test and say nothing of where they came from. */
const COMMON: ReadonlySet<string> = new Set(["", "0", "1"]);
const ENTRANCES: ReadonlySet<string> = new Set([
  "fetch",
  "WebSocket",
  "spawn",
  "spawnSync",
  "serve",
  "listen",
  "connect",
]);

const addValue = (into: Set<string>, value: string): void => {
  if (!COMMON.has(value)) {
    into.add(value);
  }
};

function calleeOf(call: ts.CallExpression | ts.NewExpression): string {
  const target = call.expression;
  if (ts.isIdentifier(target)) {
    return target.text;
  }
  if (ts.isPropertyAccessExpression(target)) {
    return target.name.text;
  }
  return "";
}

/** The `expect(...)` a matcher such as `.not.toEqual(...)` hangs on. */
function expectBelow(node: ts.Expression): ts.CallExpression | undefined {
  let at = node;
  while (ts.isPropertyAccessExpression(at) || (ts.isCallExpression(at) && !EXPECT.test(calleeOf(at)))) {
    at = at.expression;
  }
  if (ts.isCallExpression(at)) {
    return at;
  }
  return undefined;
}

/** Reads a matcher's own arguments as what the test expects; whether the call was one. */
function readMatcher(call: ts.CallExpression, name: string, unit: Unit): boolean {
  const below = expectBelow(call.expression);
  if (below === undefined || !MATCHER.test(name)) {
    return false;
  }
  const wanted = call.arguments[0]?.getText() ?? "";
  const judged = below.arguments[0]?.getText() ?? "";
  if (CALLED.test(name) || (NUMBER.test(wanted) && CALL_COUNT.test(judged))) {
    unit.isCountingCalls = true;
  }
  const expected = new Set<string>();
  unit.expected.push(expected);
  read(call.expression, unit, unit.given);
  for (const argument of call.arguments) {
    read(argument, unit, expected);
  }
  return true;
}

function readCall(node: ts.CallExpression | ts.NewExpression, unit: Unit): void {
  const name = calleeOf(node);
  unit.hasEntrance ||= ENTRANCES.has(name);
  if (ts.isCallExpression(node)) {
    unit.isAsserting ||= ASSERTS.test(name);
    if (readMatcher(node, name, unit)) {
      return;
    }
  }
  ts.forEachChild(node, (child) => read(child, unit, unit.given));
}

function read(node: ts.Node, unit: Unit, values: Set<string>): void {
  if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
    readCall(node, unit);
    return;
  }
  if (ts.isStringLiteralLike(node) || ts.isNumericLiteral(node)) {
    addValue(values, node.text);
  } else if (ts.isIdentifier(node)) {
    unit.refs.add(node.text);
  } else if (ts.isThrowStatement(node)) {
    unit.isAsserting = true;
  } else if (ts.isTaggedTemplateExpression(node)) {
    unit.hasEntrance ||= SHELL.test(node.tag.getText());
  }
  ts.forEachChild(node, (child) => read(child, unit, values));
}

function namesOf(name: ts.BindingName): string[] {
  if (ts.isIdentifier(name)) {
    return [name.text];
  }
  return [...name.elements]
    .filter((element) => ts.isBindingElement(element))
    .flatMap((element) => namesOf(element.name));
}

interface Declared {
  readonly name: string;
  readonly isTest: boolean;
  /** What is read of it: all but a test's title. */
  readonly parts: readonly ts.Node[];
}

/** What a node declares: a test, a function, a class or variables; none when what it holds is to be looked at. */
function declaredBy(node: ts.Node): readonly Declared[] {
  if (ts.isCallExpression(node)) {
    const [root] = node.expression.getText().split(ROOT_END);
    const [title, ...rest] = node.arguments;
    const hasBody = rest.some((part) => ts.isArrowFunction(part) || ts.isFunctionExpression(part));
    if ((root === "test" || root === "it") && title !== undefined && hasBody) {
      return [{ name: title.getText(), isTest: true, parts: [node.expression, ...rest] }];
    }
    return [];
  }
  if ((ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node)) && node.name !== undefined) {
    return [{ name: node.name.text, isTest: false, parts: [node] }];
  }
  if (ts.isVariableDeclaration(node) && node.initializer !== undefined) {
    return namesOf(node.name).map((name) => ({ name, isTest: false, parts: [node] }));
  }
  return [];
}

function importsOf(file: string, source: ts.SourceFile): Map<string, string> {
  const imports = new Map<string, string>();
  for (const { moduleSpecifier: from, importClause } of source.statements.filter(ts.isImportDeclaration)) {
    const bindings = importClause?.namedBindings;
    if (
      ts.isStringLiteral(from) &&
      from.text.startsWith(".") &&
      bindings !== undefined &&
      ts.isNamedImports(bindings)
    ) {
      const path = new URL(from.text, `file:///${file}`).pathname.slice(1).replace(EXTENSION, "");
      for (const element of bindings.elements) {
        imports.set(element.name.text, path);
      }
    }
  }
  return imports;
}

function sourceOf(file: string, text: string): Source {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const units: Unit[] = [];
  const visit = (node: ts.Node): void => {
    const declared = declaredBy(node);
    for (const { name, isTest, parts } of declared) {
      const unit: Unit = {
        name,
        file,
        line: source.getLineAndCharacterOfPosition(node.getStart()).line + 1,
        isTest,
        refs: new Set(),
        given: new Set(),
        expected: [],
        isAsserting: false,
        isCountingCalls: false,
        hasEntrance: false,
      };
      for (const part of parts) {
        read(part, unit, unit.given);
      }
      unit.refs.delete(name);
      units.push(unit);
    }
    if (declared.length === 0) {
      ts.forEachChild(node, visit);
    }
  };
  visit(source);
  return { units, imports: importsOf(file, source) };
}

export type { Source, Unit };
export { EXTENSION, sourceOf };
