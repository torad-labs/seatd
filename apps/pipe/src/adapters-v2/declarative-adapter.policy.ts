import { MAX_JSON_DEPTH } from "@seatd/protocol/limits";
import type { AdapterCatalog, EvidenceKind, Fields } from "@seatd/protocol/pipe-interfaces.types";
import { isAdapterCatalog, isObject } from "@seatd/protocol/pipe-interfaces-catalog";
import { isName } from "@seatd/protocol/pipe-interfaces-core";
import { recordOf } from "./pipe-lines.policy.ts";

interface Match {
  readonly name: string;
  readonly evidence: EvidenceKind;
  readonly payload: Fields;
}
interface CompiledProfile {
  readonly catalog: AdapterCatalog;
  match(line: string): Match[];
  render(name: string, payload: Fields): unknown;
}
function fieldOf(fields: Fields, path: string): unknown {
  let value: unknown = fields;
  for (const key of path.split(".")) {
    if (!(isObject(value) && Object.hasOwn(value, key))) {
      return undefined;
    }
    value = value[key];
  }
  return value;
}
const PLACEHOLDER = /^\{(?<numeric>number:)?(?<path>[\w.]+)\}$/u;
function expand(template: unknown, fields: Fields, depth = 0): unknown {
  if (depth > MAX_JSON_DEPTH) {
    throw new Error("adapter template too deep");
  }
  if (Array.isArray(template)) {
    return template.map((part) => expand(part, fields, depth + 1));
  }
  if (isObject(template)) {
    return Object.fromEntries(
      Object.entries(template).map(([key, part]) => [key, expand(part, fields, depth + 1)]),
    );
  }
  if (typeof template !== "string") {
    return template;
  }
  const match = PLACEHOLDER.exec(template);
  if (match?.[2] === undefined) {
    return template;
  }
  const value = fieldOf(fields, match[2]);
  if (value === undefined) {
    throw new Error("missing adapter field");
  }
  if (match[1] === undefined) {
    return value;
  }
  if (!isName(value) && typeof value !== "number") {
    throw new Error("missing adapter number");
  }
  const count = Number(value);
  if (!Number.isFinite(count)) {
    throw new Error("invalid adapter number");
  }
  return count;
}
function matcher(rule: Fields, isJson: boolean): (line: string) => Fields | undefined {
  if (isJson && isObject(rule.match)) {
    const fields = Object.entries(rule.match);
    return (line: string): Fields | undefined => {
      const record = recordOf(line);
      if (record !== undefined && fields.every(([key, value]) => fieldOf(record, key) === value)) {
        return record;
      }
      return undefined;
    };
  }
  if (!isJson && isName(rule.regex)) {
    const pattern = new RegExp(rule.regex, "u");
    return (line: string): Fields | undefined => {
      const match = pattern.exec(line);
      if (match === null) {
        return undefined;
      }
      return { ...match };
    };
  }
  throw new Error("invalid framing or rule");
}
function compileRule(rule: unknown, catalog: AdapterCatalog, isJson: boolean): (line: string) => Match[] {
  if (
    !(
      isObject(rule) &&
      isName(rule.name) &&
      Object.hasOwn(catalog.facts, rule.name) &&
      isObject(rule.payload)
    )
  ) {
    throw new Error("invalid fact rule");
  }
  const { name, payload } = rule;
  const evidence = catalog.evidenceKinds.find((kind) => kind === rule.evidence);
  if (evidence === undefined) {
    throw new Error("unknown evidence");
  }
  const read = matcher(rule, isJson);
  return (line: string): Match[] => {
    const fields = read(line);
    if (fields === undefined) {
      return [];
    }
    const expanded = expand(payload, fields);
    if (!isObject(expanded)) {
      throw new Error("expected fact object");
    }
    return [{ name, evidence, payload: expanded }];
  };
}
function compileProfile(value: unknown): CompiledProfile {
  if (
    !(
      isObject(value) &&
      isAdapterCatalog(value.catalog) &&
      Array.isArray(value.rules) &&
      isObject(value.templates)
    )
  ) {
    throw new Error("invalid declarative profile");
  }
  const { catalog, framing, templates } = value;
  if (framing !== "line" && framing !== "jsonl") {
    throw new Error("invalid framing");
  }
  if (
    Object.keys(catalog.actions).some((name) => !Object.hasOwn(templates, name)) ||
    Object.keys(templates).some((name) => !Object.hasOwn(catalog.actions, name))
  ) {
    throw new Error("action template mismatch");
  }
  const rules = value.rules.map((rule) => compileRule(rule, catalog, framing === "jsonl"));
  return {
    catalog,
    match(line: string): Match[] {
      return rules.flatMap((rule) => rule(line));
    },
    render(name: string, payload: Fields): unknown {
      if (!Object.hasOwn(templates, name)) {
        throw new Error("unknown action");
      }
      return expand(templates[name], payload);
    },
  };
}

export { compileProfile };
