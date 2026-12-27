import ts from "typescript";
import { properties } from "./lower-expression.adapter.ts";
import { isRecord } from "./schema.policy.ts";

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

export { errorLocation, eventKey, extractLocations };
