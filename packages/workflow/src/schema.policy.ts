import type { Diagnostic, Output, ResultSchema, WorkflowPlan } from "./plan.types.ts";
import { validObserver } from "./selection.policy.ts";

type Fields = Record<string, unknown>;
const RESERVED = new Set(["$", "$outcome", "$pipeFacts"]);
const TYPES = new Set(["string", "boolean", "number", "object", "array", "json"]);
const INTERFACE = /^[^@\s]+@[1-9]\d*$/u;

class Violation extends Error {
  readonly diagnostic: Diagnostic;

  constructor(code: string, message: string, trace: readonly string[]) {
    super(message);
    this.diagnostic = { code, message, trace };
  }
}

function reject(code: string, message: string, trace: readonly string[]): never {
  throw new Violation(code, message, trace);
}

function isRecord(value: unknown): value is Fields {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function json(value: unknown, ancestors: Set<unknown>): boolean {
  if (typeof value !== "object" || value === null) {
    return (
      value === null || typeof value === "string" || typeof value === "boolean" || Number.isFinite(value)
    );
  }
  if (ancestors.has(value)) {
    return false;
  }
  ancestors.add(value);
  let valid = false;
  if (Array.isArray(value)) {
    valid = Object.keys(value).length === value.length && value.every((v) => json(v, ancestors));
  } else if (isRecord(value)) {
    valid = Object.values(value).every((v) => json(v, ancestors));
  }
  ancestors.delete(value);
  return valid;
}

function matches(type: string, value: unknown): boolean {
  if (type === "object") {
    return isRecord(value);
  }
  if (type === "array") {
    return Array.isArray(value);
  }
  return type === "json" || typeof value === type;
}

function validOutput(schema: ResultSchema, value: unknown): value is Output {
  return (
    isRecord(value) &&
    json(value, new Set()) &&
    Object.entries(schema).every(([name, type]) => Object.hasOwn(value, name) && matches(type, value[name]))
  );
}

function text(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0 && !value.includes("\0");
}

function positive(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function names(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(text) && new Set(value).size === value.length;
}

function template(value: unknown): boolean {
  if (
    !(
      isRecord(value) &&
      text(value.adapter) &&
      text(value.cwd) &&
      (value.workspace === "shared" || value.workspace === "isolated")
    )
  ) {
    return false;
  }
  if (
    !(
      Array.isArray(value.argv) &&
      text(value.argv[0]) &&
      value.argv.every((arg) => typeof arg === "string" && !arg.includes("\0"))
    )
  ) {
    return false;
  }
  return (
    names(value.interfaces) &&
    value.interfaces.includes("conversation@1") &&
    value.interfaces.every((name) => INTERFACE.test(name)) &&
    names(value.actions) &&
    value.actions.includes("input")
  );
}

function resultSchema(value: unknown): value is ResultSchema {
  return (
    isRecord(value) &&
    Object.entries(value).every(
      ([key, kind]) => text(key) && !RESERVED.has(key) && typeof kind === "string" && TYPES.has(kind),
    )
  );
}

function reads(value: unknown): boolean {
  return Array.isArray(value) && value.every((read) => isRecord(read) && text(read.node) && text(read.field));
}

function edge(value: unknown, id: string): void {
  if (!(isRecord(value) && text(value.outcome) && text(value.target))) {
    reject("edge", "Expected an outcome and a target", [id]);
  }
  if (
    (value.max !== undefined || value.exhausted !== undefined) &&
    !(positive(value.max) && text(value.exhausted))
  ) {
    reject("bound", "A bounded edge needs a positive max and an exhaustion target", [id, value.outcome]);
  }
}

function isWait(value: Fields): boolean {
  switch (value.kind) {
    case "observe":
      return validObserver(value);
    case "agent":
      return text(value.session) && text(value.prompt);
    case "human":
      return text(value.role) && reads(value.protects);
    case "join":
      return (
        (value.mode === "all" || value.mode === "any") && names(value.members) && value.members.length > 0
      );
    case "decide":
      return names(value.pool) && names(value.outcomes) && value.outcomes.length > 0;
    case "activity":
    case "decision":
      return names(value.outcomes) && value.outcomes.length > 0;
    default:
      return false;
  }
}

function checkArtifact(value: unknown, id: string): void {
  if (
    !(
      isRecord(value) &&
      text(value.code) &&
      value.sha256 === Bun.CryptoHasher.hash("sha256", value.code, "hex")
    )
  ) {
    reject("artifact", "Missing code or mismatched SHA-256 digest", [id]);
  }
}

function fieldsOf(value: unknown, id: string): asserts value is Fields & { edges: unknown[] } {
  if (
    !(
      text(id) &&
      isRecord(value) &&
      Array.isArray(value.edges) &&
      reads(value.reads) &&
      names(value.requires) &&
      resultSchema(value.result)
    )
  ) {
    reject("node", "Expected a named step with edges, reads, requires and result schema", [id]);
  }
  for (const link of value.edges) {
    edge(link, id);
  }
}

function checkEffect(value: Fields, id: string): void {
  const { effect } = value;
  if (
    effect !== undefined &&
    (value.kind !== "activity" || (effect !== "read" && effect !== "keyed" && effect !== "reconcile"))
  ) {
    reject("effect", "Only activities declare a read, keyed or reconcile policy", [id]);
  }
}

function node(value: unknown, id: string): void {
  fieldsOf(value, id);
  checkEffect(value, id);
  switch (value.kind) {
    case "end":
    case "abort":
      if (value.reason !== undefined && typeof value.reason !== "string") {
        reject("node", "Invalid terminal reason", [id]);
      }
      return;
    case "branch":
      if (
        typeof value.isNegated !== "boolean" ||
        (typeof value.equals !== "boolean" && typeof value.equals !== "string")
      ) {
        reject("branch", "A branch compares a string or boolean", [id]);
      }
      return;
    case "fork":
      if (!text(value.join)) {
        reject("fork", "Missing join", [id]);
      }
      return;
    case "activity":
    case "decision":
      checkArtifact(value.artifact, id);
      break;
    default:
      break;
  }
  if (!isWait(value)) {
    reject("producer", "Missing wait producer, role, answers, or members", [id]);
  }
  if (!positive(value.deadlineMs)) {
    reject("deadline", "A wait needs a finite positive deadline in milliseconds", [id]);
  }
  if (!positive(value.attempts)) {
    reject("attempts", "A wait needs a positive attempt limit", [id]);
  }
}

function facts(value: unknown): boolean {
  return (
    Array.isArray(value) &&
    value.every(
      (fact) =>
        isRecord(fact) &&
        text(fact.node) &&
        text(fact.outcome) &&
        isRecord(fact.output) &&
        (fact.role === undefined || text(fact.role)),
    )
  );
}

function scenario(value: unknown): boolean {
  return (
    isRecord(value) &&
    text(value.name) &&
    (value.terminal === "end" || value.terminal === "abort") &&
    Array.isArray(value.effects) &&
    value.effects.every(text) &&
    facts(value.facts) &&
    (value.initial === undefined || facts(value.initial))
  );
}

function shape(value: unknown): asserts value is WorkflowPlan {
  if (
    !(
      isRecord(value) &&
      value.version === 1 &&
      text(value.name) &&
      text(value.start) &&
      isRecord(value.nodes) &&
      isRecord(value.sessions) &&
      Array.isArray(value.cases) &&
      json(value, new Set())
    )
  ) {
    reject("plan", "Expected a version 1 JSON workflow plan", ["plan"]);
  }
  const policy = value.resolver;
  if (
    policy !== undefined &&
    !(isRecord(policy) && names(policy.pool) && positive(policy.attempts) && positive(policy.deadlineMs))
  ) {
    reject("resolver", "Expected declared resolver sessions and positive bounds", ["resolver"]);
  }
  for (const [id, seat] of Object.entries(value.sessions)) {
    if (!(text(id) && template(seat))) {
      reject("template", "Expected an adapter, argv, cwd, workspace, conversation@1 and input", [id]);
    }
  }
  for (const [id, step] of Object.entries(value.nodes)) {
    node(step, id);
  }
  if (!value.cases.every(scenario)) {
    reject("case", "Invalid recorded scenario", ["cases"]);
  }
}

export { checkArtifact, isRecord, json, matches, positive, reject, shape, text, Violation, validOutput };
