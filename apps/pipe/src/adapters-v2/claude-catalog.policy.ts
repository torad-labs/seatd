import type { AdapterCatalog, PayloadSchema } from "@seatd/protocol/pipe-interfaces.types";

function objectWith(...required: string[]): PayloadSchema {
  return { type: "object", required };
}
const ANSWER = {
  type: "object",
  required: ["native", "prompt", "call"],
  properties: {
    native: { type: "string" },
    prompt: { type: "string" },
    call: { type: "string" },
    callFingerprint: { type: "string" },
  },
} as const;
const CATALOG: AdapterCatalog = {
  adapter: "claude-stream",
  revision: "1",
  interfaces: ["conversation@1", "prompt@1", "task@1", "tool@1", "usage@1"],
  evidenceKinds: ["protocol"],
  facts: {
    input: objectWith("input", "status"),
    turnOpened: objectWith("turn", "opener"),
    turnEnded: objectWith("turn", "opener", "status", "contributors", "unconfirmed", "reply"),
    interruptAcknowledged: objectWith("turn"),
    promptOpened: objectWith("prompt", "native", "call", "kind", "owner"),
    promptSettled: objectWith("prompt", "native", "call", "kind", "outcome"),
    taskStarted: objectWith("task", "kind", "owner", "parent"),
    taskEnded: objectWith("task", "status"),
    toolStarted: objectWith("call", "tool", "turn"),
    toolEnded: objectWith("call", "result"),
    usage: objectWith("quantity", "unit", "scope", "measurement", "mode", "provenance"),
  },
  actions: {
    input: { type: "object", required: ["text"], properties: { text: { type: "string" } } },
    question: {
      ...ANSWER,
      required: [...ANSWER.required, "answers"],
      properties: { ...ANSWER.properties, answers: { type: "object" } },
    },
    permission: {
      ...ANSWER,
      required: [...ANSWER.required, "decision"],
      properties: { ...ANSWER.properties, decision: { type: "string" } },
    },
    interrupt: { type: "object", required: ["turn"] },
  },
};

export { CATALOG };
