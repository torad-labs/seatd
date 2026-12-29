import { isJsonObjectValue } from "@seatd/protocol/field-readers";
import type { JsonValue } from "@seatd/protocol/json-value.types";
import type { VerbAccess } from "@seatd/protocol/verb-spec";
import { isVerbName, verbSpecOf } from "@seatd/protocol/verbs";
import type { WebAccessMode } from "../control/web-access.types.ts";

/** Whether a grant of the mode may send a verb whose row gives the browser this access. */
function isForwardedUnder(access: VerbAccess, mode: WebAccessMode): boolean {
  const { web } = access;
  switch (web) {
    case "watch":
      return mode === "control" || access.mode === "observe";
    case "control":
      return mode === "control";
    case "never":
      return false;
    default: {
      const unreachable: never = web;
      throw new Error(`unknown web access ${JSON.stringify(unreachable)}`);
    }
  }
}

/** Whether the verb's arguments name a file on the host for the seat's output, which no browser grant may choose. */
function hasHostDestination(args: JsonValue | undefined): boolean {
  return isJsonObjectValue(args) && ("outputLog" in args || "path" in args);
}

/**
 * Whether the gateway forwards a browser's frame to the daemon, by the access the verb's row in the protocol's
 * table gives a browser: a watch grant sends observation verbs alone, a control grant the verbs a browser may
 * drive too. A verb the table does not name, an extension's included, is never forwarded, and neither is a frame
 * that carries a token of its own. `attach` is a control verb: a raw `watch` already gives the replay stream, and
 * read-only access must never rest on an input verb having no effect. A host-only or a launcher's verb, and one whose
 * arguments name a host file for output, is never forwarded either.
 */
export function canForwardWebFrame(payload: JsonValue, mode: WebAccessMode): boolean {
  if (!isJsonObjectValue(payload) || typeof payload.verb !== "string" || "token" in payload) {
    return false;
  }
  if (!isVerbName(payload.verb)) {
    return false;
  }
  const { access } = verbSpecOf(payload.verb);
  if (access.callers === "hostOnly" || "launcher" in access || hasHostDestination(payload.args)) {
    return false;
  }
  return isForwardedUnder(access, mode);
}
