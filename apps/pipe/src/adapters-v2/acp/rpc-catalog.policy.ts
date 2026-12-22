import type { AdapterCatalog, PayloadSchema } from "@seatd/protocol/pipe-interfaces.types";
import { CATALOG } from "../claude-catalog.policy.ts";

/** ACP has no word for a background task, a subagent or a compaction. */
const WITHOUT = new Set(["taskStarted", "taskEnded", "taskStopRefused", "stop_task", "compaction"]);
function spoken<T>(schemas: Readonly<Record<string, T>>): Record<string, T> {
  return Object.fromEntries(Object.entries(schemas).filter(([name]) => !WITHOUT.has(name)));
}
const TEXT = { type: "string" } as const;
function schema(...required: string[]): PayloadSchema {
  return { type: "object", required, properties: Object.fromEntries(required.map((key) => [key, TEXT])) };
}
function setting(key: string): PayloadSchema {
  return { type: "object", properties: { value: TEXT, [key]: TEXT } };
}

const ACP_CATALOG: AdapterCatalog = {
  adapter: "acp",
  revision: "3",
  interfaces: ["process@1", "conversation@1", "prompt@1", "tool@1", "usage@1", "drain@1"],
  evidenceKinds: ["protocol", "process", "inferred"],
  facts: {
    ...spoken(CATALOG.facts),
    processStarted: { type: "object", required: ["process", "parent"] },
    processExited: { type: "object", required: ["process", "code"] },
    outputClosed: { type: "object", required: ["process", "isComplete"] },
    launcherClosed: { type: "object", required: ["isComplete"] },
    queue: schema("action", "status"),
    drain: schema("barrier"),
    session: schema("status"),
    configuration: { type: "object", required: ["number", "key", "desired", "status"] },
  },
  actions: {
    ...spoken(CATALOG.actions),
    // ACP runs one prompt at a time and queues the next, so nothing can be added to a running turn.
    input: schema("text"),
    ...Object.fromEntries(["mode", "model", "effort"].map((key) => [`set_${key}`, setting(key)])),
    drain: schema("barrier"),
    open: {
      type: "object",
      properties: { model: TEXT, mode: TEXT, effort: TEXT, resume: TEXT, setup: TEXT },
    },
  },
};

export { ACP_CATALOG };
