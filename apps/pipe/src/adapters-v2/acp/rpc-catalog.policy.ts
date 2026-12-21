import type { AdapterCatalog, PayloadSchema } from "@seatd/protocol/pipe-interfaces.types";
import { CATALOG } from "../claude-catalog.policy.ts";

const TEXT = { type: "string" } as const;
function schema(...required: string[]): PayloadSchema {
  return { type: "object", required, properties: Object.fromEntries(required.map((key) => [key, TEXT])) };
}
function catalogOf(adapter: "acp" | "codex"): AdapterCatalog {
  const settings: Record<string, PayloadSchema> = {};
  if (adapter === "acp") {
    for (const action of ["set_mode", "set_model", "set_effort"]) {
      settings[action] = schema("value");
    }
  } else {
    settings.stop_queued = schema("input");
  }
  return {
    adapter,
    revision: "1",
    interfaces: ["process@1", "conversation@1", "prompt@1", "task@1", "usage@1", "drain@1"],
    evidenceKinds: ["protocol", "process", "read", "transcript", "inferred"],
    facts: {
      ...CATALOG.facts,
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
      ...CATALOG.actions,
      ...settings,
      steer: schema("text", "turn"),
      drain: schema("barrier"),
      open: {
        type: "object",
        properties: { model: TEXT, mode: TEXT, effort: TEXT, resume: TEXT, setup: TEXT },
      },
    },
  };
}

export { catalogOf };
