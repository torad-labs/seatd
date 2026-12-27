import ts from "typescript";
import { fail, properties, unwrap } from "./lower-expression.adapter.ts";

function lookup(scope: ts.Block | ts.SourceFile, node: ts.Identifier): ts.Expression | undefined {
  for (const statement of scope.statements) {
    if (ts.isVariableStatement(statement)) {
      const declaration = statement.declarationList.declarations.find(
        (candidate) => ts.isIdentifier(candidate.name) && candidate.name.text === node.text,
      );
      if (declaration) {
        if (
          !declaration.initializer ||
          statement.declarationList.getFirstToken()?.kind !== ts.SyntaxKind.ConstKeyword
        ) {
          return fail(node, "expected constant signature");
        }
        return declaration.initializer;
      }
    }
  }
}

function initializer(node: ts.Identifier): ts.Expression {
  let scope: ts.Node | undefined = node.parent;
  while (scope) {
    if (ts.isBlock(scope) || ts.isSourceFile(scope)) {
      const value = lookup(scope, node);
      if (value) {
        return value;
      }
    }
    if (ts.isFunctionLike(scope) && scope.parameters.some((param) => param.name.getText() === node.text)) {
      break;
    }
    scope = scope.parent;
  }
  return fail(node, "expected an inline or local constant signature");
}

function resolve(node: ts.Expression, active: Set<ts.Node>): ts.Expression {
  const value = unwrap(node);
  if (active.has(value)) {
    return fail(value, "cyclic signature");
  }
  active.add(value);
  if (ts.isSatisfiesExpression(value)) {
    return resolve(value.expression, active);
  }
  if (ts.isIdentifier(value)) {
    return resolve(initializer(value), active);
  }
  return value;
}

function signatureOf(node: ts.Expression, isDestructured: boolean): Map<string, ts.Expression> {
  const signature = properties(resolve(node, new Set()));
  const isConstructor = isDestructured && signature.has("id");
  const keys = ["reads", "requests", "emits", "chooses", "attaches", "wakes", "stops", "successStops"];
  for (const [key, value] of signature) {
    const isTerminal = signature.has("successStops") && (key === "successStops" || key === "stops");
    if ((!isConstructor || isTerminal) && keys.includes(key)) {
      signature.set(key, resolve(value, new Set()));
    }
  }
  return signature;
}

export { signatureOf };
