import { MAX_JSON_DEPTH } from "@seatd/protocol/limits";
import type { AdapterCatalog, EvidenceKind, Fields } from "@seatd/protocol/pipe-interfaces.types";
import { acceptsPayload, isAdapterCatalog, isObject } from "@seatd/protocol/pipe-interfaces-catalog";
import { isName } from "@seatd/protocol/pipe-interfaces-core";
import { framed, recordOf } from "./pipe-lines.policy.ts";

interface Match {
  readonly name: string;
  readonly evidence: EvidenceKind;
  readonly payload: Fields;
}
interface CompiledProfile {
  readonly catalog: AdapterCatalog;
  readonly shouldReadStderr: boolean;
  match(line: string): Match[];
  /** What to say of a program that ended, from what its launcher knows of it. */
  atEnd(fields: Fields): Match[];
  /** What to write for an action: one line of the program's own framing. */
  render(name: string, payload: Fields): string;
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
const WHOLE = /^\{(?<numeric>number:)?(?<path>[\w.]+)\}$/u;
const WITHIN = /\{(?<path>[\w.]+)\}/gu;
/** A field the line or the action does not have, or one that is not the number it was asked to be. */
const ABSENT = Symbol("absent field");
function placed(template: string, fields: Fields): unknown {
  const whole = WHOLE.exec(template)?.groups;
  if (whole?.path === undefined) {
    // In a longer text a field reads as text. Braces that name no field are the text's own.
    return template.replace(WITHIN, (own: string, path: string): string => {
      const value = fieldOf(fields, path);
      if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
        return String(value);
      }
      return own;
    });
  }
  const value = fieldOf(fields, whole.path);
  if (value === undefined) {
    return ABSENT;
  }
  if (whole.numeric === undefined) {
    return value;
  }
  const count = Number(value);
  if (!((isName(value) || typeof value === "number") && Number.isFinite(count))) {
    return ABSENT;
  }
  return count;
}
/** A template with its fields filled in, each by `place`. What comes back absent is left out. */
function expand(template: unknown, place: (template: string) => unknown, depth = 0): unknown {
  if (depth > MAX_JSON_DEPTH) {
    throw new Error("adapter template too deep");
  }
  if (Array.isArray(template)) {
    return template.map((part) => expand(part, place, depth + 1)).filter((part) => part !== ABSENT);
  }
  if (isObject(template)) {
    return Object.fromEntries(
      Object.entries(template)
        .map(([key, part]): [string, unknown] => [key, expand(part, place, depth + 1)])
        .filter(([, part]) => part !== ABSENT),
    );
  }
  if (typeof template !== "string") {
    return template;
  }
  return place(template);
}
function matcher(rule: unknown, isJson: boolean): (line: string) => Fields | undefined {
  if (isJson && isObject(rule) && isObject(rule.match)) {
    const fields = Object.entries(rule.match);
    return (line: string): Fields | undefined => {
      const record = recordOf(line);
      if (record !== undefined && fields.every(([key, value]) => fieldOf(record, key) === value)) {
        return record;
      }
      return undefined;
    };
  }
  if (!isJson && isObject(rule) && isName(rule.regex)) {
    const pattern = new RegExp(rule.regex, "u");
    return (line: string): Fields | undefined => {
      const match = pattern.exec(line);
      if (match === null) {
        return undefined;
      }
      return { ...match, ...match.groups };
    };
  }
  throw new Error("invalid framing or rule");
}
/** A rule's fact, its payload filled in from fields. Those that lack what the fact needs give none. */
function compileFact(rule: unknown, catalog: AdapterCatalog): (fields: Fields) => Match[] {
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
  return (fields: Fields): Match[] => {
    const expanded = expand(payload, (template) => placed(template, fields));
    if (!(isObject(expanded) && acceptsPayload(catalog.facts, name, expanded))) {
      return [];
    }
    return [{ name, evidence, payload: expanded }];
  };
}
function compileRule(rule: unknown, catalog: AdapterCatalog, isJson: boolean): (line: string) => Match[] {
  const fact = compileFact(rule, catalog);
  const read = matcher(rule, isJson);
  return (line: string): Match[] => {
    const fields = read(line);
    if (fields === undefined) {
      return [];
    }
    return fact(fields);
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
  const { catalog, framing, templates, shouldReadStderr = false, atEnd = [] } = value;
  if (typeof shouldReadStderr !== "boolean") {
    throw new Error("shouldReadStderr is true or false");
  }
  if (!Array.isArray(atEnd)) {
    throw new Error("atEnd is a list of facts");
  }
  if ((shouldReadStderr || atEnd.length > 0) && Object.keys(catalog.actions).length > 0) {
    throw new Error("shouldReadStderr and atEnd are for an adapter that takes no action");
  }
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
  const endings = atEnd.map((ending) => compileFact(ending, catalog));
  return {
    catalog,
    shouldReadStderr,
    match(line: string): Match[] {
      return rules.flatMap((rule) => rule(line));
    },
    atEnd(fields: Fields): Match[] {
      return endings.flatMap((ending) => ending(fields));
    },
    render(name: string, payload: Fields): string {
      if (!Object.hasOwn(templates, name)) {
        throw new Error("unknown action");
      }
      const expanded = expand(templates[name], (template) => {
        const field = placed(template, payload);
        if (field === ABSENT) {
          throw new Error(`missing adapter field ${template}`);
        }
        return field;
      });
      if (framing === "line" && typeof expanded === "string") {
        return `${expanded}\n`;
      }
      return framed(expanded);
    },
  };
}

export type { Match };
export { compileProfile, fieldOf };
