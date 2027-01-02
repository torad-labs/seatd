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
const TEXT = { text: { type: "string" } } as const;
/** An input for no turn in particular. */
const INPUT = { type: "object", required: ["text"], properties: TEXT } as const;
const STOP_TASK = "stop_task";
/** The program's own setup request, as an action, and the fact that says what the program answered. */
const SETUP_ACTION = "initialize";
const SETUP_ACTION_FACT = "setup";
/** Settings the program takes on its input, each as `value` or under its own name. */
const SETTINGS: Readonly<Record<string, PayloadSchema>> = Object.fromEntries(
  ["model", "effort", "mode"].map((key) => [
    `set_${key}`,
    { type: "object", properties: { value: { type: "string" }, [key]: { type: "string" } } },
  ]),
);
const CATALOG: AdapterCatalog = {
  adapter: "claude-stream",
  revision: "3",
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
    plan: { type: "object", required: ["steps", "turn"], properties: { steps: { type: "array" } } },
    settings: objectWith("from"),
    /** What became of a setting asked of the program: `ready` once it is in force, `failed` with its own words. */
    session: {
      type: "object",
      required: ["status", "action"],
      properties: { status: { type: "string" }, action: { type: "string" }, detail: { type: "string" } },
    },
    /** What the program answered to its setup request: `ready`, or `failed` with its own words. */
    [SETUP_ACTION_FACT]: {
      type: "object",
      required: ["status", "action"],
      properties: { status: { type: "string" }, action: { type: "string" }, detail: { type: "string" } },
    },
    compaction: objectWith("status", "turn"),
    taskStopRefused: objectWith("task", "action", "detail"),
    usage: objectWith("quantity", "unit", "scope", "measurement", "mode", "provenance"),
  },
  actions: {
    input: { ...INPUT, properties: { ...TEXT, turn: { type: "string" } } },
    // With `answers`, or with a `decision` of `deny` from somebody who gives none.
    question: {
      ...ANSWER,
      properties: { ...ANSWER.properties, answers: { type: "object" }, decision: { type: "string" } },
    },
    permission: {
      ...ANSWER,
      required: [...ANSWER.required, "decision"],
      properties: { ...ANSWER.properties, decision: { type: "string" } },
    },
    interrupt: { type: "object", required: ["turn"] },
    // The program's own setup request, for a caller with no front that sends it. It is sent to the program once.
    [SETUP_ACTION]: { type: "object" },
    ...SETTINGS,
    [STOP_TASK]: { type: "object", required: ["task"], properties: { task: { type: "string" } } },
  },
};

/** Programs whose bridge keeps a message for the next turn, so none can be promised to the one that runs. */
const QUEUES: ReadonlySet<string> = new Set(["agy", "codex"]);

function catalogOf(adapter: string): AdapterCatalog {
  if (!QUEUES.has(adapter)) {
    return { ...CATALOG, adapter };
  }
  return { ...CATALOG, adapter, actions: { ...CATALOG.actions, input: INPUT } };
}

export { CATALOG, catalogOf, INPUT, SETUP_ACTION, SETUP_ACTION_FACT };
