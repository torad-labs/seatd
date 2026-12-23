import { MAX_JSON_DEPTH } from "@seatd/protocol/limits";
import type { AdapterFact, Fields } from "@seatd/protocol/pipe-interfaces.types";
import { isObject } from "@seatd/protocol/pipe-interfaces-catalog";
import { isName } from "@seatd/protocol/pipe-interfaces-core";
import { isTranslatorRequirements } from "@seatd/protocol/pipe-translators";
import type { TranslatorRequirements } from "@seatd/protocol/pipe-translators.types";
import { parseWireLine } from "./translator-wire.policy.ts";

const PLACEHOLDER = /^\{(?<numeric>number:)?(?<path>[\w.]+)\}$/u;

interface CompiledFactRule {
  readonly fact: string;
  render(fact: AdapterFact, sessionId: string): unknown;
}

interface CompiledClientRule {
  match(record: Fields): { readonly action: string; readonly payload: Fields } | undefined;
}

interface CompiledTranslatorSpec {
  readonly requirements: TranslatorRequirements;
  readonly factRules: readonly CompiledFactRule[];
  readonly clientRules: readonly CompiledClientRule[];
}

function fieldOf(fields: Fields, path: string): unknown {
  let current: unknown = fields;
  for (const segment of path.split(".")) {
    if (!(isObject(current) && Object.hasOwn(current, segment))) {
      return undefined;
    }
    current = current[segment];
  }
  return current;
}

function expandTemplate(template: unknown, fields: Fields, depth = 0): unknown {
  if (depth > MAX_JSON_DEPTH) {
    throw new Error("translator template too deep");
  }
  if (Array.isArray(template)) {
    return template.map((entry) => expandTemplate(entry, fields, depth + 1));
  }
  if (isObject(template)) {
    return Object.fromEntries(
      Object.entries(template).map(([key, entry]) => [key, expandTemplate(entry, fields, depth + 1)]),
    );
  }
  if (typeof template !== "string") {
    return template;
  }
  const match = PLACEHOLDER.exec(template);
  if (match?.groups?.path === undefined) {
    return template;
  }
  const value = fieldOf(fields, match.groups.path);
  if (value === undefined) {
    throw new Error(`missing translator field ${match.groups.path}`);
  }
  if (match.groups.numeric === undefined) {
    return value;
  }
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) {
    throw new Error(`invalid numeric translator field ${match.groups.path}`);
  }
  return parsed;
}

function compileFactRule(rule: unknown): CompiledFactRule {
  if (!(isObject(rule) && isName(rule.fact) && Object.hasOwn(rule, "frame"))) {
    throw new Error("invalid declarative translator fact rule");
  }
  const factName = rule.fact;
  const frameTemplate = rule.frame;
  let matchEntries: readonly (readonly [string, unknown])[] = [];
  if (rule.match !== undefined) {
    if (!isObject(rule.match)) {
      throw new Error("invalid declarative translator fact match");
    }
    matchEntries = Object.entries(rule.match);
  }
  return {
    fact: factName,
    render(fact: AdapterFact, sessionId: string): unknown {
      const scope: Fields = {
        id: fact.id,
        name: fact.name,
        generation: fact.generation,
        evidence: fact.evidence,
        sessionId,
        payload: fact.payload,
      };
      if (!matchEntries.every(([path, expected]) => fieldOf(scope, path) === expected)) {
        return undefined;
      }
      return expandTemplate(frameTemplate, scope);
    },
  };
}

function compileClientRule(rule: unknown): CompiledClientRule {
  if (!(isObject(rule) && isObject(rule.match) && isName(rule.action) && isObject(rule.payload))) {
    throw new Error("invalid declarative translator client rule");
  }
  const matchEntries = Object.entries(rule.match);
  const actionName = rule.action;
  const payloadTemplate = rule.payload;
  return {
    match(record: Fields): { readonly action: string; readonly payload: Fields } | undefined {
      if (!matchEntries.every(([path, expected]) => fieldOf(record, path) === expected)) {
        return undefined;
      }
      const expanded = expandTemplate(payloadTemplate, record);
      if (!isObject(expanded)) {
        throw new Error("declarative translator action payload must be object");
      }
      return { action: actionName, payload: expanded };
    },
  };
}

function compileTranslatorSpec(spec: unknown): CompiledTranslatorSpec {
  if (!(isObject(spec) && isTranslatorRequirements(spec.requirements))) {
    throw new Error("invalid declarative translator spec");
  }
  const rawFactRules = spec.onFact ?? [];
  const rawClientRules = spec.onClient ?? [];
  if (!(Array.isArray(rawFactRules) && Array.isArray(rawClientRules))) {
    throw new Error("declarative translator rules must be arrays");
  }
  return {
    requirements: spec.requirements,
    factRules: rawFactRules.map(compileFactRule),
    clientRules: rawClientRules.map(compileClientRule),
  };
}

function parseClientForDeclarative(line: string): Fields | undefined {
  return parseWireLine(line);
}

export type { CompiledTranslatorSpec };
export { compileTranslatorSpec, parseClientForDeclarative };
