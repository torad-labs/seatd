import type { AdapterCatalog, PayloadSchema } from "@seatd/protocol/pipe-interfaces.types";
import { CATALOG } from "../claude-catalog.policy.ts";

const TEXT = { type: "string" } as const;

function setting(key: string): readonly [string, PayloadSchema] {
  return [`set_${key}`, { type: "object", properties: { value: TEXT, [key]: TEXT } }];
}

/** The bridge says how a turn ended, and an acknowledged interrupt says less than that. */
const FACTS: AdapterCatalog["facts"] = Object.fromEntries(
  Object.entries(CATALOG.facts).filter(([name]) => name !== "interruptAcknowledged"),
);

const AGY_CATALOG: AdapterCatalog = {
  ...CATALOG,
  adapter: "agy",
  // The first read what the bridge drew for Desktop.
  revision: "2",
  evidenceKinds: ["protocol", "read", "transcript"],
  facts: {
    ...FACTS,
    said: { type: "object", required: ["turn", "kind", "text"] },
    /** What became of a setting: `ready` once it is in force, `failed` with why it is not. */
    session: { type: "object", required: ["status", "action"], properties: { status: TEXT, detail: TEXT } },
  },
  actions: {
    ...CATALOG.actions,
    // The bridge keeps a message the turn did not read for the next one, so none can be promised to a turn.
    input: { type: "object", required: ["text"], properties: { text: TEXT } },
    ...Object.fromEntries(["model", "effort", "mode"].map(setting)),
  },
};

export { AGY_CATALOG };
