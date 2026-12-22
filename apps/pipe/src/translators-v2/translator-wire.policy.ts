import type { JsonValue } from "@seatd/protocol/json-value.types";
import type { ActionReceipt, PipeAction, TargetEntity } from "@seatd/protocol/pipe-actions.types";
import type { Fields } from "@seatd/protocol/pipe-interfaces.types";
import { isObject } from "@seatd/protocol/pipe-interfaces-catalog";
import { isName } from "@seatd/protocol/pipe-interfaces-core";
import type { TranslatorAction, TranslatorOutput } from "@seatd/protocol/pipe-translators.types";

const CONTROL_KINDS: ReadonlyMap<string, string> = new Map([
  ["interrupt", "interrupt"],
  ["permission", "answer_prompt"],
  ["question", "answer_question"],
  ["answer_prompt", "answer_prompt"],
  ["answer_question", "answer_question"],
  ["cancel_work", "cancel_work"],
  ["drain", "drain"],
]);

const TARGET_ENTITY_KINDS: ReadonlySet<string> = new Set(["turn", "prompt", "task", "config", "session"]);

function isTargetEntityKind(value: unknown): value is TargetEntity["kind"] {
  return typeof value === "string" && TARGET_ENTITY_KINDS.has(value);
}

function parseTargetEntity(value: unknown): TargetEntity | undefined {
  if (!(isObject(value) && isTargetEntityKind(value.kind))) {
    return undefined;
  }
  if (typeof value.id !== "string" || value.id.trim().length === 0) {
    return undefined;
  }
  if (value.expectedState !== undefined) {
    if (typeof value.expectedState !== "string" || value.expectedState.trim().length === 0) {
      return undefined;
    }
    return { kind: value.kind, id: value.id, expectedState: value.expectedState };
  }
  return { kind: value.kind, id: value.id };
}

function wireObject(entries: readonly (readonly [string, unknown])[]): Fields {
  const present: [string, unknown][] = [];
  for (const [key, value] of entries) {
    if (value !== undefined) {
      present.push([key, value]);
    }
  }
  return Object.fromEntries(present);
}

function framedWire(value: unknown): string {
  return `${JSON.stringify(value)}\n`;
}

function parseWireLine(line: string): Fields | undefined {
  const trimmed = line.trim();
  if (trimmed.length === 0) {
    return undefined;
  }
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (isObject(parsed)) {
      return parsed;
    }
  } catch (error: unknown) {
    if (!(error instanceof SyntaxError)) {
      throw error;
    }
  }
  return undefined;
}

function toJsonValue(value: unknown): JsonValue {
  if (value === null || typeof value === "string" || typeof value === "boolean") {
    return value;
  }
  if (typeof value === "number") {
    if (Number.isFinite(value)) {
      return value;
    }
    return 0;
  }
  if (Array.isArray(value)) {
    return value.map((entry) => toJsonValue(entry));
  }
  if (isObject(value)) {
    const pairs: [string, JsonValue][] = [];
    for (const [key, entry] of Object.entries(value)) {
      if (entry !== undefined) {
        pairs.push([key, toJsonValue(entry)]);
      }
    }
    return Object.fromEntries(pairs);
  }
  return null;
}

interface ActionBuildOptions {
  readonly id: string;
  readonly source: string;
  readonly actor: string;
  readonly generation: number;
  readonly name: string;
  readonly payload: Fields;
  readonly targetEntity?: TargetEntity | undefined;
  readonly workId?: string | undefined;
}

function buildTranslatorAction(options: ActionBuildOptions): TranslatorAction {
  const mappedControl = CONTROL_KINDS.get(options.name);
  let lane: "ordinary" | "control" = "ordinary";
  let kind = options.name;
  if (mappedControl !== undefined) {
    lane = "control";
    kind = mappedControl;
  }
  const pipeAction: PipeAction = {
    sender: options.actor,
    id: options.id,
    source: options.source,
    expectedGeneration: options.generation,
    class: lane,
    kind,
    payload: toJsonValue(options.payload),
    ...(options.targetEntity !== undefined && { targetEntity: options.targetEntity }),
    ...(options.workId !== undefined && { workId: options.workId }),
  };
  return {
    id: options.id,
    actor: options.actor,
    generation: options.generation,
    name: options.name,
    payload: options.payload,
    pipeAction,
  };
}

/** Why an action went no further, in the program's own words when it gave any. */
function refusalOf(receipt: Pick<ActionReceipt, "outcome" | "reason" | "detail" | "failure">): string {
  const { detail, failure, reason, outcome } = receipt;
  let words: string | undefined;
  if (failure !== undefined && "words" in failure) {
    ({ words } = failure);
  }
  return [detail, words, reason].find(isName) ?? outcome;
}

function emptyTranslatorOutput(): TranslatorOutput {
  return { frames: [], actions: [] };
}

function mergeTranslatorOutputs(outputs: readonly TranslatorOutput[]): TranslatorOutput {
  const frames: string[] = [];
  const actions: TranslatorAction[] = [];
  const rawInput: string[] = [];
  const rawBytes: Uint8Array[] = [];
  for (const output of outputs) {
    frames.push(...output.frames);
    actions.push(...output.actions);
    if (output.rawInput !== undefined) {
      rawInput.push(...output.rawInput);
    }
    if (output.rawBytes !== undefined) {
      rawBytes.push(...output.rawBytes);
    }
  }
  return {
    frames,
    actions,
    ...(rawInput.length > 0 && { rawInput }),
    ...(rawBytes.length > 0 && { rawBytes }),
  };
}

export type { ActionBuildOptions };
export {
  buildTranslatorAction,
  emptyTranslatorOutput,
  framedWire,
  mergeTranslatorOutputs,
  parseTargetEntity,
  parseWireLine,
  refusalOf,
  wireObject,
};
