import ts from "typescript";
import { properties } from "./lower-ast.adapter.ts";
import { isRecord } from "./schema.policy.ts";

interface LocationEdit {
  start: number;
  end: number;
  value: string;
}

const ERROR_SEPARATOR = /[^\w.-]+/u;

function eventKey(arg: ts.ObjectLiteralExpression): string | undefined {
  if (!arg.properties.every((p) => ts.isPropertyAssignment(p) || ts.isShorthandPropertyAssignment(p))) {
    return undefined;
  }
  const node = properties(arg).get("when");
  if (!node) {
    return undefined;
  }
  if (ts.isStringLiteralLike(node)) {
    return node.text;
  }
  return node.getText();
}

function recordLocation(
  row: unknown,
  name: string,
  context: { tag: string; locations: Map<string, string> },
): void {
  if (!isRecord(row)) {
    return;
  }
  const location = row[context.tag];
  if (typeof location !== "string") {
    return;
  }
  let identity = row.id;
  if (name === "specs") {
    identity = row.name;
  }
  if (typeof identity === "string") {
    context.locations.set(`@${identity}`, location);
  }
  if (name === "rules" && typeof row.when === "string") {
    context.locations.set(`@event:${row.when}`, location);
  }
}

function extractLocations(raw: unknown, locations: Map<string, string>): unknown {
  const tag = locations.get("@tag");
  if (tag === undefined || tag === "" || !isRecord(raw)) {
    return raw;
  }
  for (const name of ["rules", "reducers", "specs"]) {
    const rows = raw[name];
    if (Array.isArray(rows)) {
      for (const row of rows) {
        recordLocation(row, name, { tag, locations });
      }
    }
  }
  return JSON.parse(
    JSON.stringify(raw, (key: string, value: unknown) => {
      if (key === tag) {
        return;
      }
      return value;
    }),
  );
}

function errorLocation(error: Error, locations: ReadonlyMap<string, string>, path: string): string {
  if ("ruleId" in error && typeof error.ruleId === "string") {
    const position = locations.get(`@${error.ruleId}`);
    if (position !== undefined && position !== "") {
      return position;
    }
  }
  const tokens = error.message.split(ERROR_SEPARATOR);
  return (
    tokens.map((key) => locations.get(`@${key}`)).find(Boolean) ??
    tokens
      .toReversed()
      .map((key) => locations.get(`@event:${key}`))
      .find(Boolean) ??
    tokens
      .toReversed()
      .map((key) => key && locations.get(key))
      .find(Boolean) ??
    locations.get("") ??
    `${path}:1:1`
  );
}

function tagDeclarationCall(
  call: ts.CallExpression,
  name: string,
  options: {
    readonly arg: ts.Expression;
    readonly tag: string | undefined;
    readonly position: string;
    readonly namespaces: ReadonlySet<string>;
    readonly edits: LocationEdit[];
  },
): void {
  const { arg, tag, position, namespaces, edits } = options;
  const isSdkCall =
    ts.isIdentifier(call.expression) || namespaces.has(call.expression.getText().split(".")[0] ?? "");
  const isDeclaration =
    ((name === "on" || name === "reduce") && isSdkCall) ||
    (name === "on" && ts.isObjectLiteralExpression(arg));
  if (tag !== undefined && isDeclaration) {
    const start = call.getStart();
    edits.push(
      { start, end: start, value: "({...(" },
      { start: call.end, end: call.end, value: `),${JSON.stringify(tag)}:${JSON.stringify(position)}})` },
    );
  }
}

function locateDeclarationCall(
  call: ts.CallExpression,
  name: string,
  options: {
    readonly namespaces: ReadonlySet<string>;
    readonly edits: LocationEdit[];
    readonly locations: Map<string, string>;
  },
): void {
  const [arg] = call.arguments;
  if (!(arg && ["spec", "monitor", "on", "program", "cluster", "port", "reduce"].includes(name))) {
    return;
  }
  const source = call.getSourceFile();
  const at = source.getLineAndCharacterOfPosition(call.getStart());
  const position = `${source.fileName}:${at.line + 1}:${at.character + 1}`;
  tagDeclarationCall(call, name, {
    arg,
    tag: options.locations.get("@tag"),
    position,
    namespaces: options.namespaces,
    edits: options.edits,
  });
  if (ts.isStringLiteralLike(arg)) {
    options.locations.set(arg.text, position);
    if (name === "spec" || name === "monitor") {
      options.locations.set(`@${arg.text}`, position);
    }
  }
  if (name === "on" && ts.isObjectLiteralExpression(arg)) {
    const when = eventKey(arg);
    if (when !== undefined) {
      options.locations.set(when, position);
    }
  }
  if (name === "program" || name === "cluster") {
    options.locations.set("", position);
  }
}

export type { LocationEdit };
export { errorLocation, eventKey, extractLocations, locateDeclarationCall };
