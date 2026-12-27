import ts from "typescript";
import { fail, properties, unwrap } from "./lower-expression.adapter.ts";

function initializer(node: ts.Identifier): ts.Expression {
  let scope: ts.Node | undefined = node.parent;
  while (scope) {
    if (ts.isBlock(scope) || ts.isSourceFile(scope)) {
      for (const statement of scope.statements) {
        if (!ts.isVariableStatement(statement)) continue;
        for (const decl of statement.declarationList.declarations) {
          if (!ts.isIdentifier(decl.name) || decl.name.text !== node.text) continue;
          if (
            !decl.initializer ||
            statement.declarationList.getFirstToken()?.kind !== ts.SyntaxKind.ConstKeyword
          )
            return fail(node, "expected constant signature");
          return decl.initializer;
        }
      }
    }
    if (ts.isFunctionLike(scope) && scope.parameters.some((param) => param.name.getText() === node.text))
      break;
    scope = scope.parent;
  }
  return fail(node, "expected an inline or local constant signature");
}

function resolve(node: ts.Expression, active: Set<ts.Node>): ts.Expression {
  const value = unwrap(node);
  if (active.has(value)) return fail(value, "cyclic signature");
  active.add(value);
  if (ts.isSatisfiesExpression(value)) return resolve(value.expression, active);
  if (ts.isIdentifier(value)) return resolve(initializer(value), active);
  return value;
}

function signatureOf(node: ts.Expression): Map<string, ts.Expression> {
  const signature = properties(resolve(node, new Set()));
  for (const [key, value] of signature) {
    if (
      ["reads", "requests", "emits", "chooses", "attaches", "wakes", "stops", "successStops"].includes(key)
    ) {
      signature.set(key, resolve(value, new Set()));
    }
  }
  return signature;
}

export { signatureOf };
