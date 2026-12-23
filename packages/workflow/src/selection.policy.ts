import { CORE, isCoreName } from "@seatd/protocol/pipe-interfaces-core";
import { OBSERVATION } from "./graph.policy.ts";
import type { WorkflowTranslator } from "./plan.types.ts";

const SOURCE = /^[A-Za-z0-9._:@/-]{1,128}$/u;
const UNSAFE = /[\p{Cc}\p{Cs}]/u;
const PUBLISHED = /^[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9._-]*@[1-9]\d*$/u;
const TRANSLATOR_KEYS = new Set(["facts", "interfaces", "contracts", "derives", "artifact"]);
const ALWAYS = new Set([
  "turnEnded",
  "promptOpened",
  "promptSettled",
  "processExited",
  "failure",
  "error",
  "actionFailed",
]);

// Filters are additive, not a way to disable safety evidence. Only the core
// interfaces have a portable mapping from a name to a set of facts.
function selects(translator: WorkflowTranslator | undefined, name: string): boolean {
  return (
    ALWAYS.has(name) ||
    translator?.facts?.includes(name) === true ||
    (isCoreName(name) && translator?.interfaces?.some((value) => value === CORE[name]) === true) ||
    translator?.interfaces?.some((value) => translator.contracts?.[value]?.includes(name) === true) === true
  );
}

/** Whether the workflow can ever hear this fact: from the pipe, or from its own translator program. */
function hears(translator: WorkflowTranslator | undefined, name: string): boolean {
  return selects(translator, name) || translator?.derives?.includes(name) === true;
}

function label(value: unknown): value is string {
  return typeof value === "string" && value.trim() === value && value.length > 0 && !value.includes("\0");
}

function unique(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(label) && new Set(value).size === value.length;
}

type Contracts = Readonly<Record<string, readonly string[]>>;

/** A published interface is namespaced, so it can never be taken for one of seatd's own or a later one. */
function contractsOf(value: unknown): Contracts | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const contracts: Record<string, readonly string[]> = {};
  for (const [name, facts] of Object.entries(value)) {
    if (!(PUBLISHED.test(name) && unique(facts)) || facts.length === 0 || facts.some(isOurs)) {
      return undefined;
    }
    contracts[name] = facts;
  }
  return contracts;
}

function isOurs(name: string): boolean {
  return isCoreName(name) || ALWAYS.has(name);
}

/** What a program derives is a name of its own: neither seatd's evidence nor a fact the pipe itself publishes. */
function validDerived(value: unknown, translator: object): boolean {
  return (
    unique(value) && value.length > 0 && !value.some((name) => isOurs(name) || selects(translator, name))
  );
}

function validTranslator(value: unknown): boolean {
  if (value === undefined) {
    return true;
  }
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  let contracts: Contracts | undefined = {};
  if ("contracts" in value) {
    contracts = contractsOf(value.contracts);
  }
  const known = new Set<string>([...Object.values(CORE), ...Object.keys(contracts ?? {})]);
  return (
    contracts !== undefined &&
    Object.keys(value).every((key) => TRANSLATOR_KEYS.has(key)) &&
    (!("facts" in value) || unique(value.facts)) &&
    (!("interfaces" in value) ||
      (unique(value.interfaces) && value.interfaces.every((name) => known.has(name)))) &&
    "derives" in value === "artifact" in value &&
    (!("derives" in value) || validDerived(value.derives, value))
  );
}

function validObserver(node: Record<string, unknown>): boolean {
  const { source, directory, fact, after, result } = node;
  return (
    label(source) &&
    SOURCE.test(source) &&
    typeof directory === "string" &&
    directory.startsWith("/") &&
    !UNSAFE.test(directory) &&
    directory
      .slice(1)
      .split("/")
      .every((part) => !["", ".", ".."].includes(part)) &&
    label(fact) &&
    typeof after === "number" &&
    Number.isSafeInteger(after) &&
    after >= 0 &&
    !("session" in node || "argv" in node || "actions" in node || "prompt" in node) &&
    result !== null &&
    typeof result === "object" &&
    Object.keys(result).length === Object.keys(OBSERVATION).length &&
    Object.entries(result).every(([key, type]) =>
      Object.entries(OBSERVATION).some(([name, expected]) => key === name && type === expected),
    )
  );
}

export { hears, selects, validObserver, validTranslator };
