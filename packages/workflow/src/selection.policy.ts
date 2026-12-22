import { CORE, isCoreName } from "@seatd/protocol/pipe-interfaces-core";
import { OBSERVATION } from "./graph.policy.ts";
import type { WorkflowTranslator } from "./plan.types.ts";

const SOURCE = /^[A-Za-z0-9._:@/-]{1,128}$/u;
const UNSAFE = /[\p{Cc}\p{Cs}]/u;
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
    (isCoreName(name) && translator?.interfaces?.some((value) => value === CORE[name]) === true)
  );
}

function label(value: unknown): value is string {
  return typeof value === "string" && value.trim() === value && value.length > 0 && !value.includes("\0");
}

function unique(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(label) && new Set(value).size === value.length;
}

function validTranslator(value: unknown): boolean {
  if (value === undefined) {
    return true;
  }
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const interfaces = new Set<string>(Object.values(CORE));
  return (
    Object.keys(value).every((key) => key === "facts" || key === "interfaces") &&
    (!("facts" in value) || unique(value.facts)) &&
    (!("interfaces" in value) ||
      (unique(value.interfaces) && value.interfaces.every((name) => interfaces.has(name))))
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

export { selects, validObserver, validTranslator };
