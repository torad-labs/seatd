import { isJsonObjectValue } from "@seatd/protocol/field-readers";
import type { JsonValue } from "@seatd/protocol/json-value.types";
import type { WebAccessMode } from "../control/web-access.types.ts";

const WATCH_VERBS = new Set([
  "list",
  "alive",
  "status",
  "readScreen",
  "capture",
  "whoami",
  "deliveryStatus",
  "subscribe",
  "watch",
  "watchResize",
  "sessionInspect",
  "workspaceList",
  "workspaceGet",
]);

/**
 * Watch access forwards observation verbs alone. `attach` stays out in every form: a raw `watch` already gives the
 * replay stream, and read-only access must never rest on an input verb having no effect (09-wire-protocol.md,
 * Attach streaming; 22-remote-access.md).
 */
export function canForwardWebFrame(payload: JsonValue, mode: WebAccessMode): boolean {
  if (!isJsonObjectValue(payload) || typeof payload.verb !== "string" || "token" in payload) {
    return false;
  }
  if (mode === "control") {
    // A gateway may be presenting host.token. The browser grant isn't the local owner's consent.
    return ![
      "attemptLeases",
      "taskSignals",
      "fleet",
      "fleetMeter",
      "spawnIsolated",
      "isolationStatus",
      "isolationReconcile",
    ].includes(payload.verb);
  }
  return WATCH_VERBS.has(payload.verb);
}
