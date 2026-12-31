import { actionsOf } from "./capability-actions.policy.ts";
import { isToken } from "./expr.policy.ts";
import { byKey, type Shape } from "./field-schema.policy.ts";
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

function validateOutcomeField(
  outcomeField: string | undefined,
  options: { readonly isStdio: boolean; readonly label: string },
): void {
  if (outcomeField === undefined) {
    return;
  }
  if (!options.isStdio) {
    throw new Error(`${options.label}: outcomeField requires native stdio`);
  }
  if (!isToken(outcomeField)) {
    throw new Error(`${options.label}: invalid outcomeField ${outcomeField}`);
  }
}

function validatePair(endpoint: Endpoint, name: string, effect: Effect, qualified: string): void {
  const { io } = endpoint.template;
  const isStdio = io === "stdio";
  const pair = endpoint.outcomes?.[name];
  if (pair === undefined || !Object.hasOwn(effect.outcomes, pair.success)) {
    throw new Error(`${qualified}: native ${io} requires distinct declared success and failure outcomes`);
  }
  validateOutcomeField(pair.outcomeField, { isStdio, label: qualified });
  if (pair.failure !== undefined) {
    if (!Object.hasOwn(effect.outcomes, pair.failure) || (!isStdio && pair.success === pair.failure)) {
      throw new Error(`${qualified}: native ${io} requires distinct declared success and failure outcomes`);
    }
  } else if (!(isStdio && (pair.outcomeField !== undefined || pair.exitCodes !== undefined))) {
    throw new Error(`${qualified}: native ${io} requires distinct declared success and failure outcomes`);
  }
  if (pair.exitCodes !== undefined) {
    if (!isStdio) {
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
      endpointFor(cap.endpoint, actionsOf(cap), `${cap.id}.`, effects);
    }
  }
}

interface NativeOperation {
  readonly exitCodes?: Readonly<Record<string, string>>;
  readonly outcomeField?: string;
  readonly timeoutMs?: number;
  readonly outcomes: Readonly<Record<string, Shape>>;
  readonly success?: string;
  readonly failure?: string;
}

function resolveFailureOutcome(
  op: NativeOperation,
  success: string | undefined,
  options: { readonly names: readonly string[]; readonly isNativeStdio: boolean },
): string | undefined {
  if (op.failure !== undefined) {
    if (!Object.hasOwn(op.outcomes, op.failure) || (!options.isNativeStdio && op.failure === success)) {
      return undefined;
    }
    return op.failure;
  }
  return options.names.find((name) => name !== success);
}

function outcomeEntryFor(
  action: string,
  op: NativeOperation,
  options: { readonly isNativeStdio: boolean },
): NonNullable<Endpoint["outcomes"]>[string] | undefined {
  const { isNativeStdio } = options;
  const names = Object.keys(op.outcomes);
  const success = op.success ?? names[0];
  const failure = resolveFailureOutcome(op, success, { names, isNativeStdio });
  const { exitCodes, outcomeField } = op;
  validateOutcomeField(outcomeField, { isStdio: isNativeStdio, label: action });
  if (exitCodes !== undefined) {
    if (!isNativeStdio) {
      throw new Error(`${action}: exit codes require native stdio`);
    }
    validateCodes(exitCodes, op.outcomes, action);
  }
  const isSingleMappedStdio = isNativeStdio && (outcomeField !== undefined || exitCodes !== undefined);
  if (success === undefined || (failure === undefined && !isSingleMappedStdio)) {
    return undefined;
  }
  return {
    success,
    ...(failure !== undefined && { failure }),
    ...(exitCodes !== undefined && { exitCodes }),
    ...(outcomeField !== undefined && { outcomeField }),
  };
}

function endpointOutcomes(
  operations: Readonly<Record<string, NativeOperation>>,
  isNativeStdio: boolean,
): NonNullable<Endpoint["outcomes"]> {
  const outcomes: Record<string, NonNullable<Endpoint["outcomes"]>[string]> = {};
  for (const [action, op] of Object.entries(operations)) {
    const entry = outcomeEntryFor(action, op, { isNativeStdio });
    if (entry !== undefined) {
      outcomes[action] = entry;
    }
  }
  return outcomes;
}

function endpointTimeouts(
  operations: Readonly<Record<string, { readonly timeoutMs?: number }>>,
): NonNullable<Endpoint["timeouts"]> {
  const entries: [string, number][] = [];
  for (const [action, op] of Object.entries(operations).toSorted(byKey)) {
    if (op.timeoutMs !== undefined) {
      if (!Number.isSafeInteger(op.timeoutMs) || op.timeoutMs < 1) {
        throw new Error(`${action}: expected positive integer timeoutMs`);
      }
      entries.push([action, op.timeoutMs]);
    }
  }
  return Object.fromEntries(entries);
}

function withServiceTimeouts(
  provider: Endpoint | undefined,
  operations: Readonly<Record<string, { readonly timeoutMs?: number }>>,
): Endpoint | undefined {
  const timeouts = endpointTimeouts(operations);
  if (provider !== undefined && Object.keys(timeouts).length > 0) {
    if (provider.timeouts !== undefined) {
      throw new Error("Specify action timeouts on either the service or endpoint");
    }
    return { ...provider, timeouts };
  }
  return provider;
}

const OUTCOME_PAIR_KEYS: ReadonlySet<string> = new Set(["success", "failure", "exitCodes", "outcomeField"]);

function isValidOutcomePair(pair: NonNullable<Endpoint["outcomes"]>[string], isStdio: boolean): boolean {
  if (!isRecord(pair) || Object.keys(pair).some((key) => !OUTCOME_PAIR_KEYS.has(key))) {
    return false;
  }
  if (!isToken(pair.success)) {
    return false;
  }
  if (pair.outcomeField !== undefined && !(isStdio && isToken(pair.outcomeField))) {
    return false;
  }
  if (pair.exitCodes !== undefined && !isStdio) {
    return false;
  }
  if (pair.failure !== undefined) {
    return isToken(pair.failure) && (isStdio || pair.success !== pair.failure);
  }
  return isStdio && (pair.outcomeField !== undefined || pair.exitCodes !== undefined);
}

function validateEndpointOutcomes(value: Endpoint): void {
  const { actions } = value;
  const isStdio = value.template.io === "stdio";
  for (const [key, pair] of Object.entries(value.outcomes ?? {})) {
    if (!(actions.includes(key) && isValidOutcomePair(pair, isStdio))) {
      throw new Error("Invalid endpoint outcomes");
    }
  }
}

function pinEndpointTimeouts(value: Endpoint, cleanupMs: number): Endpoint["timeouts"] {
  const { timeouts, actions, template } = value;
  if (timeouts === undefined) {
    return undefined;
  }
  if (!isRecord(timeouts) || Object.keys(timeouts).length === 0) {
    throw new Error(`${template.id}: expected bounded endpoint action timeouts`);
  }
  const entries = Object.entries(timeouts).toSorted(byKey);
  for (const [actionName, limitMs] of entries) {
    if (
      !(
        actions.includes(actionName) &&
        Number.isSafeInteger(limitMs) &&
        limitMs >= 1 &&
        Number.isSafeInteger(limitMs + cleanupMs)
      )
    ) {
      throw new Error(`${template.id}: invalid action timeoutMs for ${actionName}`);
    }
  }
  return Object.fromEntries(entries);
}

export type { NativeOperation };
export {
  checkNativeOutcomes,
  endpointOutcomes,
  endpointTimeouts,
  pinEndpointTimeouts,
  validateEndpointOutcomes,
  withServiceTimeouts,
};
