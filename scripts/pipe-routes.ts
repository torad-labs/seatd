import ts from "typescript";

// Start at the ports which write new input or handle a foreground control.
// Resolve helpers by symbol, including aliases, function values and imported
// helpers. An approved spelling at a call site does not approve its body.
type Report = (node: ts.Node, reason: string) => void;
const roots = new Set([
  "writable",
  "usesEditor",
  "view",
  "typeInput",
  "sendInput",
  "submit",
  "advanceInput",
  "enter",
  "requestModel",
  "control",
  "rootOpportunity",
  "interrupt",
  "read",
]);
const links = new Set([
  "refs",
  "recipients",
  "stopRequest",
  "hasRecipient",
  "outputIds",
  "inputIds",
  "isReceived",
  "hasDeparted",
  "witnessed",
  "visibleCount",
  "stopReplies",
]);
function isWrite(node: ts.PropertyAccessExpression): boolean {
  const call = node.parent;
  return (
    ts.isPropertyAccessExpression(call) &&
    call.name.text === "set" &&
    ts.isCallExpression(call.parent) &&
    call.parent.expression === call &&
    ts.isExpressionStatement(call.parent.parent)
  );
}
function access(n: ts.Node, report: Report, checker: ts.TypeChecker): void {
  if (ts.isPropertyAccessExpression(n) && links.has(n.name.text)) {
    if ((n.name.text === "inputIds" || n.name.text === "stopReplies") && isWrite(n)) {
      return;
    }
    report(n, `outbound route reads ${n.name.text}`);
  }
  if (ts.isBindingElement(n) && links.has((n.propertyName ?? n.name).getText())) {
    report(n, "outbound route aliases receipt history");
  }
  if (ts.isElementAccessExpression(n)) {
    const key = n.argumentExpression;
    const base = checker.getTypeAtLocation(n.expression);
    if (
      (ts.isStringLiteral(key) && links.has(key.text)) ||
      base.getProperties().some((p) => links.has(p.name))
    ) {
      report(n, "indirect access in outbound route");
    }
  }
}
function nameOf(n: ts.Node): string | undefined {
  if (ts.isFunctionDeclaration(n) || ts.isMethodDeclaration(n) || ts.isGetAccessorDeclaration(n)) {
    return n.name?.getText();
  }
  if (ts.isVariableDeclaration(n) || ts.isPropertyDeclaration(n)) {
    return n.name.getText();
  }
  return undefined;
}

function value(symbol: ts.Symbol | undefined, checker: ts.TypeChecker): ts.Declaration | undefined {
  if (!symbol) {
    return;
  }
  if (symbol.flags === ts.SymbolFlags.Alias) {
    return checker.getAliasedSymbol(symbol).valueDeclaration;
  }
  return symbol.valueDeclaration;
}
function inspectRoutes(files: readonly ts.SourceFile[], report: Report): void {
  const options: ts.CompilerOptions = {
    noLib: true,
    types: [],
    target: ts.ScriptTarget.Latest,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
  };
  const host = ts.createCompilerHost(options);
  const sources = new Map(files.map((f) => [f.fileName, f]));
  host.getSourceFile = (path: string): ts.SourceFile | undefined => sources.get(path);
  const program = ts.createProgram([...sources.keys()], options, host);
  const checker = program.getTypeChecker();
  const visited = new Set<ts.Node>();
  const follow = (node: ts.Node): void => {
    if (visited.has(node)) {
      return;
    }
    visited.add(node);
    access(node, report, checker);
    if (ts.isIdentifier(node)) {
      const d = value(checker.getSymbolAtLocation(node), checker);
      if (d && sources.has(d.getSourceFile().fileName)) {
        followValue(d, follow);
      }
    }
    ts.forEachChild(node, follow);
  };
  const start = (n: ts.Node): void => {
    inspectMutation(n, checker, report);
    const name = nameOf(n);
    if (name !== undefined && roots.has(name)) {
      if (isEdit(n)) {
        // An addressed queue edit may look up its own target only, never list the others.
        inspectEdit(n, report, checker);
      } else {
        follow(n);
      }
    }
    ts.forEachChild(n, start);
  };
  for (const f of files) {
    start(f);
  }
}
function isEdit(d: ts.Node): boolean {
  return (
    ts.isMethodDeclaration(d) &&
    d.name.getText() === "control" &&
    ts.isClassDeclaration(d.parent) &&
    d.parent.name?.text === "TerminalDelivery" &&
    d.parameters.length === 1 &&
    d.parameters[0]?.type?.getText() === "Control"
  );
}
function followValue(d: ts.Declaration, follow: (node: ts.Node) => void): void {
  if (isEdit(d)) {
    return;
  }
  if (ts.isFunctionDeclaration(d) || ts.isMethodDeclaration(d) || ts.isGetAccessorDeclaration(d)) {
    if (d.body) {
      follow(d.body);
    }
  } else if (
    (ts.isVariableDeclaration(d) || ts.isPropertyAssignment(d) || ts.isPropertyDeclaration(d)) &&
    d.initializer
  ) {
    follow(d.initializer);
  }
}
function inspectEdit(n: ts.Node, report: Report, checker: ts.TypeChecker): void {
  if (
    !(
      ts.isPropertyAccessExpression(n) &&
      n.name.text === "inputIds" &&
      ts.isPropertyAccessExpression(n.parent) &&
      n.parent.name.text === "get"
    )
  ) {
    access(n, report, checker);
  }
  ts.forEachChild(n, (c) => inspectEdit(c, report, checker));
}

// A result address is a point lookup by owner step. Enumerating the map,
// retaining an alias or clearing unrelated IDs reconstructs a turn.
function inspectOutput(n: ts.Node, report: Report): void {
  if (ts.isPropertyAccessExpression(n) && n.name.text === "outputIds") {
    const op = n.parent;
    if (
      !(
        ts.isPropertyAccessExpression(op) &&
        ["get", "set", "delete"].includes(op.name.text) &&
        ts.isCallExpression(op.parent)
      ) ||
      op.parent.expression !== op
    ) {
      report(n, "result routing requires a native step lookup");
    }
  }
  if (ts.isBindingElement(n) && (n.propertyName ?? n.name).getText() === "outputIds") {
    report(n, "aliased result routing");
  }
  if (
    ts.isElementAccessExpression(n) &&
    ts.isStringLiteral(n.argumentExpression) &&
    n.argumentExpression.text === "outputIds"
  ) {
    report(n, "indirect result routing");
  }
}

function inspectMutation(n: ts.Node, checker: ts.TypeChecker, report: Report): void {
  if (
    !(
      ts.isPropertyAccessExpression(n) &&
      ts.isIdentifier(n.expression) &&
      ["set", "clear", "delete", "add", "push", "unshift"].includes(n.name.text)
    )
  ) {
    return;
  }
  const d = value(checker.getSymbolAtLocation(n.expression), checker);
  if (d && ts.isVariableDeclaration(d) && ts.isSourceFile(d.parent.parent.parent)) {
    report(n, "mutable module table");
  }
}

export { inspectOutput, inspectRoutes };
