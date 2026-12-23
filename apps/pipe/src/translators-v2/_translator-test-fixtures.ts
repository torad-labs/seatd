import type { AdapterCatalog, AdapterFact, Fields } from "@seatd/protocol/pipe-interfaces.types";
import { isObject } from "@seatd/protocol/pipe-interfaces-catalog";
import type { TranslatorAction, TranslatorStreamEvent } from "@seatd/protocol/pipe-translators.types";
import { parseWireLine } from "./translator-wire.policy.ts";

const STEP_MS = 10;

const DESKTOP_FULL_CATALOG: AdapterCatalog = {
  adapter: "agent-v2",
  revision: "1",
  interfaces: ["conversation@1", "prompt@1", "task@1", "usage@1", "drain@1"],
  facts: {
    input: { type: "object" },
    turnOpened: { type: "object" },
    turnEnded: { type: "object" },
    promptOpened: { type: "object" },
    promptSettled: { type: "object" },
    taskStarted: { type: "object" },
    taskEnded: { type: "object" },
    usage: { type: "object" },
  },
  actions: Object.fromEntries([
    ["input", { type: "object", required: ["text"] }],
    ["interrupt", { type: "object", required: ["turn"] }],
    ["permission", { type: "object", required: ["decision"] }],
    ["question", { type: "object", required: ["answers"] }],
    ["set_model", { type: "object", required: ["model"] }],
    ["set_effort", { type: "object", required: ["effort"] }],
    ["clear", { type: "object", required: ["trigger"] }],
    ["stop_task", { type: "object", required: ["task"] }],
  ]),
  evidenceKinds: ["protocol"],
};

const AGY_WORKFLOW_CATALOG: AdapterCatalog = {
  adapter: "agy-v2",
  revision: "1",
  interfaces: ["conversation@1", "task@1", "usage@1", "agy/workflow@1"],
  facts: {
    turnOpened: { type: "object" },
    turnEnded: { type: "object" },
    taskStarted: { type: "object" },
    taskEnded: { type: "object" },
    usage: { type: "object" },
    workflowRunStarted: { type: "object", required: ["runId", "workflow"] },
    workflowRunEnded: { type: "object", required: ["runId", "status"] },
  },
  actions: {
    input: { type: "object", required: ["text"] },
    interrupt: { type: "object", required: ["turn"] },
  },
  evidenceKinds: ["protocol"],
};

const INCOMPATIBLE_CATALOG: AdapterCatalog = {
  adapter: "progress-only",
  revision: "1",
  interfaces: ["progress@1"],
  facts: { progress: { type: "object" } },
  actions: {},
  evidenceKinds: ["process"],
};

function factEvent(fact: AdapterFact, seq: number): TranslatorStreamEvent {
  return { kind: "fact", child: fact.generation, seq, at: seq * STEP_MS, fact };
}

function makeFact(
  id: string,
  name: string,
  options: { readonly generation?: number; readonly parents?: readonly string[]; readonly payload: Fields },
): AdapterFact {
  return {
    id,
    generation: options.generation ?? 1,
    revision: "1",
    parents: options.parents ?? [],
    evidence: "protocol",
    name,
    payload: options.payload,
  };
}

function parseFrames(frames: readonly string[]): Fields[] {
  const parsed: Fields[] = [];
  for (const frame of frames) {
    const record = parseWireLine(frame);
    if (record === undefined) {
      throw new Error(`expected JSON object frame: ${frame}`);
    }
    parsed.push(record);
  }
  return parsed;
}

function requireAction(actions: readonly TranslatorAction[]): TranslatorAction {
  const [first] = actions;
  if (first === undefined) {
    throw new Error("expected translator action");
  }
  return first;
}

function fieldOfFirst(frames: readonly string[], outer: string, inner: string): unknown {
  const [first] = parseFrames(frames);
  if (first !== undefined && isObject(first[outer])) {
    return first[outer][inner];
  }
  return undefined;
}

export {
  AGY_WORKFLOW_CATALOG,
  DESKTOP_FULL_CATALOG,
  factEvent,
  fieldOfFirst,
  INCOMPATIBLE_CATALOG,
  makeFact,
  parseFrames,
  requireAction,
  STEP_MS,
};
