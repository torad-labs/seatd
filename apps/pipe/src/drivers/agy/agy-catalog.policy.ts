import type { AdapterCatalog, PayloadSchema } from "@seatd/protocol/pipe-interfaces.types";
import { SESSION_REQUESTS } from "../../acp/acp-record-actions.policy.ts";
import { CATALOG, INPUT, SETUP_ACTION_FACT } from "../claude-catalog.policy.ts";

const TEXT = { type: "string" } as const;
const REPLY_MCP = "reply_mcp";
const REPLY_HOOK = "reply_hook";
const SDK_REPLY: PayloadSchema = {
  type: "object",
  required: ["id"],
  properties: { id: TEXT, result: { type: "object" }, error: TEXT },
};
const INTERRUPT_SESSION = "interrupt_session";
const STOP_CARRIED = "stop_carried_task";

function setting(key: string): readonly [string, PayloadSchema] {
  return [`set_${key}`, { type: "object", properties: { value: TEXT, [key]: TEXT } }];
}

/**
 * The bridge says how a turn ended, and an acknowledged interrupt says less than that. Its session answers `initialize`
 * as it answers every request of a front (`sessionReply`), and never with the word of a program set up by an action.
 */
const UNSAID: ReadonlySet<string> = new Set(["interruptAcknowledged", SETUP_ACTION_FACT]);
const FACTS: AdapterCatalog["facts"] = Object.fromEntries(
  Object.entries(CATALOG.facts).filter(([name]) => !UNSAID.has(name)),
);

const AGY_CATALOG: AdapterCatalog = {
  ...CATALOG,
  adapter: "agy",
  revision: "3",
  evidenceKinds: ["protocol", "read", "transcript"],
  facts: {
    ...FACTS,
    said: { type: "object", required: ["turn", "kind", "text"] },
    inputShown: { type: "object", required: ["input"], properties: { input: TEXT } },
    messageBoundary: { type: "object", required: ["id", "status"], properties: { id: TEXT, status: TEXT } },
    notice: { type: "object", required: ["status"], properties: { status: TEXT } },
    taskRow: {
      type: "object",
      required: ["task", "row", "call", "work", "status"],
      properties: { task: TEXT, row: TEXT, call: TEXT, work: TEXT, status: TEXT },
    },
    taskList: { type: "object", required: ["rows"], properties: { rows: { type: "array" } } },
    taskProgress: {
      type: "object",
      required: ["task"],
      properties: { task: TEXT, summary: TEXT, tools: { type: "array" } },
    },
    mcpCall: {
      type: "object",
      required: ["id", "server", "message"],
      properties: { id: TEXT, server: TEXT, message: { type: "object" } },
    },
    mcpCancelled: { type: "object", required: ["id"], properties: { id: TEXT } },
    /** A hook the client registered, to be run before a call of a tool the client serves. */
    hookCall: {
      type: "object",
      required: ["id", "callback", "call", "input"],
      properties: { id: TEXT, callback: TEXT, call: TEXT, input: { type: "object" } },
    },
    hookCancelled: { type: "object", required: ["id"], properties: { id: TEXT } },
    sessionReply: {
      type: "object",
      required: ["action", "name", "status"],
      properties: {
        action: TEXT,
        name: TEXT,
        status: TEXT,
        result: { type: "object" },
        detail: TEXT,
        code: TEXT,
      },
    },
    /** What became of a setting: `ready` once it is in force, `failed` with why it is not. */
    session: { type: "object", required: ["status", "action"], properties: { status: TEXT, detail: TEXT } },
  },
  actions: {
    ...CATALOG.actions,
    // The bridge keeps a message the turn did not read for the next one, so none can be promised to a turn.
    input: { ...INPUT, properties: { ...INPUT.properties, blocks: { type: "array" } } },
    [REPLY_MCP]: SDK_REPLY,
    [REPLY_HOOK]: SDK_REPLY,
    ...Object.fromEntries(SESSION_REQUESTS.map((name) => [name, { type: "object" }])),
    ...Object.fromEntries(["model", "effort", "mode"].map(setting)),
  },
};

/** Only the Desktop that owns the in-process session may ask it to resolve a retained row or a held prompt. */
const DESKTOP_CATALOG: AdapterCatalog = {
  ...AGY_CATALOG,
  actions: {
    ...AGY_CATALOG.actions,
    [INTERRUPT_SESSION]: { type: "object" },
    [STOP_CARRIED]: { type: "object", properties: { task: TEXT } },
  },
};

export { AGY_CATALOG, DESKTOP_CATALOG };
