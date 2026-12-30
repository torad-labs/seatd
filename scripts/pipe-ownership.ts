import ts from "typescript";
import { importPaths } from "./import-paths.ts";
import {
  delegates,
  history,
  routing,
  tables,
  transportCalls,
  transportProperties,
} from "./pipe-capabilities.ts";
import { inspectOutput, inspectRoutes } from "./pipe-routes.ts";
import fields from "./pipe-storage.json" with { type: "json" };

// Each address has an explicit data shape. No slot for an unissued command or a conversation lifetime.
const layouts: Readonly<Record<string, Readonly<Record<string, string>>>> = fields;

const SPACE = /\s+/gu;
const roots = [
  "drivers/agy/agy-interactive.adapter.ts",
  "translators/desktop-operations.service.ts",
  "stream/operation-binding.service.ts",
];
const pipe = "apps/pipe/src/";
type Report = (node: ts.Node, reason: string) => void;

function field(
  owner: string,
  node: ts.PropertyDeclaration | ts.PropertySignature | ts.ParameterDeclaration,
  report: Report,
): void {
  const key = node.name.getText();
  if (
    !Object.hasOwn(layouts[owner] ?? {}, key) ||
    ts.getModifiers(node)?.some((m) => m.kind === ts.SyntaxKind.StaticKeyword)
  ) {
    report(node, `unreviewed storage ${owner}.${key}`);
  }
  const expected = layouts[owner]?.[key];
  let shape = node.type?.getText();
  if (shape === undefined && "initializer" in node) {
    shape = node.initializer?.getText();
  }
  shape = shape?.replace(SPACE, "").replaceAll(";}", "}");
  if (
    ["InputAddress", "StopReply"].includes(owner) &&
    !ts.getModifiers(node)?.some((m) => m.kind === ts.SyntaxKind.ReadonlyKeyword)
  ) {
    report(node, "mutable wire address");
  }
  if (expected !== undefined && shape !== expected) {
    report(node, `changed correlation shape ${owner}.${key}`);
  }
}
function inspectClass(node: ts.ClassLikeDeclaration, report: Report): void {
  const name = node.name?.text ?? "(anonymous)";
  if (
    node.heritageClauses?.some(
      (c) =>
        c.token === ts.SyntaxKind.ExtendsKeyword && c.types.some((t) => t.expression.getText() !== "Error"),
    ) === true
  ) {
    report(node, "inherited endpoint storage");
  }
  for (const m of node.members) {
    if (ts.isIndexSignatureDeclaration(m) || ts.isClassStaticBlockDeclaration(m)) {
      report(m, "dynamic class storage");
    }
    if (ts.isPropertyDeclaration(m)) {
      field(name, m, report);
    }
    if (ts.isConstructorDeclaration(m)) {
      parameters(m, name, report);
    }
  }
}
function parameters(m: ts.ConstructorDeclaration, name: string, report: Report): void {
  for (const p of m.parameters) {
    if (ts.isParameterPropertyDeclaration(p, m)) {
      field(name, p, report);
    }
  }
}
function inspectModule(node: ts.VariableStatement, report: Report): void {
  if (node.declarationList.getFirstToken()?.kind !== ts.SyntaxKind.ConstKeyword) {
    report(node, "mutable module binding");
  }
  for (const d of node.declarationList.declarations) {
    const init = d.initializer;
    if (
      init &&
      (!tables.has(d.name.getText()) ||
        (ts.isNewExpression(init) &&
          (["WeakMap", "WeakSet"].includes(init.expression.getText()) ||
            (init.expression.getText() === "Map" && !init.arguments?.some(ts.isArrayLiteralExpression))))) &&
      (ts.isNewExpression(init) ||
        ts.isCallExpression(init) ||
        ts.isObjectLiteralExpression(init) ||
        ts.isArrayLiteralExpression(init) ||
        ts.isParenthesizedExpression(init) ||
        ts.isAsExpression(init) ||
        ts.isSatisfiesExpression(init))
    ) {
      report(d, "module storage");
    }
  }
}
function inspectWriter(node: ts.Node, report: Report): void {
  if (
    ts.isPropertyAccessExpression(node) &&
    !transportProperties.has(node.name.text) &&
    !transportCalls.has(node.name.text)
  ) {
    report(node, "unreviewed writer input");
  }
  if (ts.isCallExpression(node)) {
    const call = node.expression;
    let key = call.getText();
    if (ts.isPropertyAccessExpression(call)) {
      key = call.name.text;
    }
    if (!transportCalls.has(key)) {
      report(call, "unreviewed writer dependency");
    }
  }
  ts.forEachChild(node, (child) => inspectWriter(child, report));
}
function inspectRead(node: ts.Node, report: Report, calls: string[] | undefined): void {
  if (ts.isCallExpression(node) && calls) {
    const call = node.expression;
    let named = call.getText();
    if (ts.isPropertyAccessExpression(call) && ts.isArrayLiteralExpression(call.expression)) {
      named = call.name.text;
    }
    if (!calls.includes(named)) {
      report(call, "unreviewed command dependency");
    }
  }
  if (ts.isElementAccessExpression(node)) {
    report(node, "indirect access in outbound route");
  }
  if (ts.isPropertyAccessExpression(node) && history.has(node.name.text)) {
    report(node, `outbound route reads ${node.name.text}`);
  }
  if (ts.isBindingElement(node) && history.has((node.propertyName ?? node.name).getText())) {
    report(node, "outbound route aliases receipt history");
  }
  ts.forEachChild(node, (child) => inspectRead(child, report, calls));
}
function inspectClosure(node: ts.Block, report: Report): void {
  for (const statement of node.statements.filter(ts.isVariableStatement)) {
    const mutable = statement.declarationList.getFirstToken()?.kind !== ts.SyntaxKind.ConstKeyword;
    for (const d of statement.declarationList.declarations) {
      const init = d.initializer;
      if (mutable && d.name.getText() !== "closed") {
        report(d, "mutable binding closure");
      }
      if (init && stored(init, d.name.getText())) {
        report(d, "binding closure storage");
      }
    }
  }
}
function stored(init: ts.Expression, name: string): boolean {
  if (ts.isNewExpression(init)) {
    return init.expression.getText() !== "AbortController";
  }
  if (ts.isCallExpression(init)) {
    return !["createPrivateJournalDir", "exchangeJournal", "relay"].includes(init.expression.getText());
  }
  return ts.isArrayLiteralExpression(init) || (ts.isObjectLiteralExpression(init) && name !== "channel");
}
function inspectRoutine(n: ts.MethodDeclaration | ts.FunctionDeclaration, report: Report): void {
  if (!n.body) {
    return;
  }
  const name = n.name?.getText() ?? "";
  if (routing.has(name)) {
    inspectRead(n.body, report, delegates.get(name)?.split(" "));
  }
  if (name === "writable" || name === "usesEditor") {
    inspectWriter(n.body, report);
  }
  if (["bindOperations", "desktopOperations", "bind", "relay"].includes(name)) {
    inspectClosure(n.body, report);
  }
}
function inspectRecord(n: ts.InterfaceDeclaration, report: Report): void {
  if (!Object.hasOwn(layouts, n.name.text)) {
    return;
  }
  if (n.heritageClauses) {
    report(n, "inherited correlation storage");
  }
  for (const m of n.members) {
    if (ts.isPropertySignature(m)) {
      field(n.name.text, m, report);
    }
    if (ts.isIndexSignatureDeclaration(m)) {
      report(m, "indexed correlation storage");
    }
  }
}
function inspectSource(n: ts.Node, report: Report): void {
  inspectOutput(n, report);
  if (ts.isClassLike(n)) {
    inspectClass(n, report);
  }
  if (ts.isInterfaceDeclaration(n)) {
    inspectRecord(n, report);
  }
  if (ts.isVariableStatement(n) && ts.isSourceFile(n.parent)) {
    inspectModule(n, report);
  }
  if (ts.isTypeAliasDeclaration(n) && Object.hasOwn(layouts, n.name.text)) {
    report(n, "hidden correlation storage");
  }
  if (ts.isFunctionDeclaration(n) || ts.isMethodDeclaration(n)) {
    inspectRoutine(n, report);
  }
  if (ts.isIdentifier(n) && ["globalThis", "eval"].includes(n.text)) {
    report(n, "global escape");
  }
  if (
    ts.isCallExpression(n) &&
    ["Object.assign", "Reflect.set", "Object.defineProperty"].includes(n.expression.getText())
  ) {
    report(n, "dynamic storage");
  }
  ts.forEachChild(n, (child) => inspectSource(child, report));
}

// Follow imports, including renamed helpers. Files outside the pairing layer
// provide explicit platform services, protocol definitions and process I/O.

const externalDirectory = /^(?:acp|composition|adapters)\//u;
async function ownershipFindings(root: string): Promise<string[]> {
  const findings: string[] = [];
  const seen = new Set<string>();
  const sources: ts.SourceFile[] = [];
  const report: Report = (n: ts.Node, reason: string): void => {
    const source = n.getSourceFile();
    const pos = source.getLineAndCharacterOfPosition(n.getStart(source));
    const path = source.fileName.slice(root.length + 1);
    findings.push(`${path}:${pos.line + 1}: rules.md 1-2: ${reason}`);
  };
  async function visit(path: string): Promise<void> {
    if (seen.has(path)) {
      return;
    }
    seen.add(path);
    const url = Bun.pathToFileURL([root, pipe + path].join("/"));
    const text = await Bun.file(url).text();
    const source = ts.createSourceFile(Bun.fileURLToPath(url), text, ts.ScriptTarget.Latest, true);
    sources.push(source);
    inspectSource(source, report);
    const dependencies = importPaths(source)
      .filter((name) => name.startsWith(".") && name.endsWith(".ts"))
      .map((name) => new URL(name, url).pathname.split(pipe).at(-1) ?? "")
      .filter((dep) => !(externalDirectory.test(dep) || dep.startsWith("/")));
    await Promise.all(dependencies.map(visit));
  }
  await Promise.all(roots.map(visit));
  inspectRoutes(sources, report);
  return [...new Set(findings)].sort((a, b) => a.localeCompare(b));
}

if (Bun.main === import.meta.path) {
  const issues: string[] = await ownershipFindings(process.cwd());
  if (issues.length > 0) {
    console.error(issues.join("\n"));
    process.exitCode = 1;
  }
}

export { ownershipFindings };
