import type { Shape } from "./field-schema.policy.ts";
import type { CheckObjective, Contract, Effect, Endpoint } from "./program-data.types.ts";
import { isRecord } from "./schema.policy.ts";

const maxExit = 255;
function validateCodes(codes: unknown, outcomes: Readonly<Record<string, unknown>>, label: string): void {
  if (!isRecord(codes) || Object.keys(codes).length === 0) {
    throw new Error(`${label}: expected an exit code map`);
  }
  for (const [key, target] of Object.entries(codes)) {
    const code = Number(key);
    if (
      String(code) !== key ||
      !Number.isSafeInteger(code) ||
      code < 0 ||
      code > maxExit ||
      typeof target !== "string" ||
      !Object.hasOwn(outcomes, target)
    ) {
      throw new Error(`${label}: invalid exit mapping ${key} → ${JSON.stringify(target)}`);
    }
  }
}

function validatePair(endpoint: Endpoint, name: string, effect: Effect, qualified: string): void {
  const { io } = endpoint.template;
  const pair = endpoint.outcomes?.[name];
  if (
    !pair ||
    pair.success === pair.failure ||
    !Object.hasOwn(effect.outcomes, pair.success) ||
    !Object.hasOwn(effect.outcomes, pair.failure)
  ) {
    throw new Error(`${qualified}: native ${io} requires distinct declared success and failure outcomes`);
  }
  if (pair.exitCodes !== undefined) {
    if (io !== "stdio") {
      throw new Error(`${qualified}: exit codes require native stdio`);
    }
    validateCodes(pair.exitCodes, effect.outcomes, qualified);
  }
}

function endpointFor(
  endpoint: Endpoint,
  names: readonly string[],
  prefix: string,
  effects: Contract["effects"],
): void {
  const { io } = endpoint.template;
  if (io === undefined || io === "jsonl") {
    return;
  }
  for (const name of names) {
    const qualified = prefix + name;
    const effect = effects[qualified] ?? effects[name];
    if (effect) {
      validatePair(endpoint, name, effect, qualified);
    }
  }
}

function checkNativeOutcomes(objective: CheckObjective): void {
  const effects = objective.contract?.effects;
  if (!effects) {
    return;
  }
  if (objective.endpoint) {
    endpointFor(objective.endpoint, objective.endpoint.actions, "", effects);
  }
  for (const cap of objective.caps ?? []) {
    if (cap.kind !== "daemon-stream" && cap.endpoint) {
      let names = cap.endpoint.actions;
      if (cap.kind === "service") {
        names = cap.actions;
      }
      endpointFor(cap.endpoint, names, `${cap.id}.`, effects);
    }
  }
}

interface NativeOperation {
  readonly exitCodes?: Readonly<Record<string, string>>;
  readonly outcomes: Readonly<Record<string, Shape>>;
  readonly success?: string;
  readonly failure?: string;
}
function endpointOutcomes(
  operations: Readonly<Record<string, NativeOperation>>,
  isNativeStdio: boolean,
): NonNullable<Endpoint["outcomes"]> {
  const outcomes: Record<string, NonNullable<Endpoint["outcomes"]>[string]> = {};
  for (const [action, op] of Object.entries(operations)) {
    const names = Object.keys(op.outcomes);
    const success = op.success ?? names[0];
    const failure = op.failure ?? names.find((name) => name !== success);
    const { exitCodes } = op;
    if (exitCodes !== undefined) {
      if (!isNativeStdio) {
        throw new Error(`${action}: exit codes require native stdio`);
      }
      validateCodes(exitCodes, op.outcomes, action);
    }
    if (success && failure) {
      outcomes[action] = { success, failure, ...(exitCodes && { exitCodes }) };
    }
  }
  return outcomes;
}

export type { NativeOperation };
export { checkNativeOutcomes, endpointOutcomes };
