import type { AdapterFact, CoreFact, CoreInterface, CorePayloads, Fields } from "./pipe-interfaces.types.ts";

function isName(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

const CORE: Readonly<Record<keyof CorePayloads, CoreInterface>> = {
  processStarted: "process@1",
  processExited: "process@1",
  outputClosed: "process@1",
  launcherClosed: "process@1",
  input: "conversation@1",
  turnOpened: "conversation@1",
  turnEnded: "conversation@1",
  said: "conversation@1",
  interruptAcknowledged: "conversation@1",
  promptOpened: "prompt@1",
  promptSettled: "prompt@1",
  taskStarted: "task@1",
  taskEnded: "task@1",
  toolStarted: "tool@1",
  toolEnded: "tool@1",
  usage: "usage@1",
  queue: "drain@1",
  drain: "drain@1",
  progress: "progress@1",
};
function one(value: unknown, ...choices: string[]): boolean {
  return typeof value === "string" && choices.includes(value);
}
function optional(value: unknown): boolean {
  return value === undefined || isName(value);
}
/** A list of names, none of them twice. */
function isUniqueNames(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(isName) && new Set(value).size === value.length;
}
function prompt(p: Fields): boolean {
  return (
    isName(p.prompt) &&
    isName(p.native) &&
    isName(p.call) &&
    one(p.kind, "question", "permission") &&
    optional(p.capability)
  );
}
function amount(value: unknown): boolean {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}
const PARTS = ["input", "output", "cacheRead", "cacheWritten"] as const;
function hasFields(value: unknown): value is Fields {
  return typeof value === "object" && value !== null;
}
function parted(value: unknown): boolean {
  return hasFields(value) && PARTS.every((part) => amount(value[part]));
}
function measured(p: Fields): boolean {
  return (
    amount(p.quantity) &&
    optional(p.model) &&
    (p.limit === undefined || amount(p.limit)) &&
    (p.contextWindow === undefined || (amount(p.contextWindow) && Number.isSafeInteger(p.contextWindow))) &&
    (p.parts === undefined || parted(p.parts)) &&
    isName(p.scope) &&
    isName(p.unit) &&
    isName(p.provenance) &&
    one(p.mode, "incremental", "cumulative", "snapshot") &&
    one(p.measurement, "time", "tokens", "spend", "context")
  );
}
const SHAPES: Readonly<Record<keyof CorePayloads, (p: Fields) => boolean>> = {
  processStarted: (p: Fields): boolean => isName(p.process) && (p.parent === null || isName(p.parent)),
  processExited: (p: Fields): boolean => isName(p.process) && Number.isSafeInteger(p.code),
  outputClosed: (p: Fields): boolean => isName(p.process) && typeof p.isComplete === "boolean",
  launcherClosed: (p: Fields): boolean => typeof p.isComplete === "boolean",
  input: (p: Fields): boolean =>
    isName(p.input) &&
    optional(p.turn) &&
    one(
      p.status,
      "accepted",
      "dispatched",
      "entered",
      "absorbed",
      "requeued",
      "withdrawn",
      "dropped",
      "uncertain",
    ),
  turnOpened: (p: Fields): boolean => isName(p.turn) && (p.opener === null || isName(p.opener)),
  turnEnded: (p: Fields): boolean =>
    isName(p.turn) &&
    (p.opener === null || isName(p.opener)) &&
    isUniqueNames(p.contributors) &&
    isUniqueNames(p.unconfirmed) &&
    one(p.status, "succeeded", "failed", "interrupted", "incomplete", "requeued", "lost", "replaced") &&
    ((p.status === "succeeded" && typeof p.reply === "string") ||
      (p.status !== "succeeded" && p.reply === null && optional(p.detail))),
  said: (p: Fields): boolean =>
    isName(p.turn) &&
    one(p.kind, "text", "thinking") &&
    typeof p.text === "string" &&
    (p.isEnd === undefined || typeof p.isEnd === "boolean"),
  interruptAcknowledged: (p: Fields): boolean => isName(p.turn),
  promptOpened: (p: Fields): boolean =>
    prompt(p) &&
    isName(p.owner) &&
    optional(p.agent) &&
    (p.isBetweenTurns === undefined || p.isBetweenTurns === true) &&
    optional(p.delegate) &&
    optional(p.tool) &&
    optional(p.title) &&
    optional(p.callFingerprint) &&
    (p.secretAnswers === undefined || isUniqueNames(p.secretAnswers)) &&
    (p.input === undefined || (typeof p.input === "object" && p.input !== null && !Array.isArray(p.input))) &&
    (p.delegate === undefined) === (p.capability === undefined),
  promptSettled: (p: Fields): boolean =>
    prompt(p) && optional(p.actor) && one(p.outcome, "allowed", "denied", "answered", "withdrawn", "lost"),
  taskStarted: (p: Fields): boolean =>
    isName(p.task) &&
    isName(p.owner) &&
    isName(p.parent) &&
    one(p.kind, "foreground", "background", "subagent", "workflow") &&
    optional(p.title) &&
    optional(p.stop),
  taskEnded: (p: Fields): boolean =>
    isName(p.task) && one(p.status, "stopped", "failed", "succeeded", "lost"),
  toolStarted: (p: Fields): boolean =>
    isName(p.call) &&
    isName(p.tool) &&
    (p.turn === null || isName(p.turn)) &&
    (p.input === undefined || (typeof p.input === "object" && p.input !== null && !Array.isArray(p.input))),
  toolEnded: (p: Fields): boolean =>
    isName(p.call) &&
    one(p.result, "ok", "error", "lost") &&
    (p.output === undefined || typeof p.output === "string"),
  usage: measured,
  queue: (p: Fields): boolean => isName(p.action) && one(p.status, "queued", "removed"),
  drain: (p: Fields): boolean => one(p.barrier, "transport", "settlement", "handover"),
  // Any measurement has a name. Counts are whole numbers.
  progress: (p: Fields): boolean =>
    isName(p.metric) &&
    typeof p.value === "number" &&
    Number.isFinite(p.value) &&
    (!one(p.metric, "step", "pass", "fail") || (Number.isSafeInteger(p.value) && p.value >= 0)),
};
function isCoreName(name: string): name is keyof CorePayloads {
  return Object.hasOwn(CORE, name);
}
function isCoreFact(fact: AdapterFact): fact is CoreFact {
  return isCoreName(fact.name) && SHAPES[fact.name](fact.payload);
}

export { CORE, isCoreFact, isCoreName, isName, isUniqueNames };
