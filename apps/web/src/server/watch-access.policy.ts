import { isJsonObjectValue } from "@seatd/protocol/field-readers";
import type { JsonValue } from "@seatd/protocol/json-value.types";
import type { RealmRefusal, VerbAccess } from "@seatd/protocol/verb-spec";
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

function outputDestinationRefusal(
  heldRealm: string,
  verb: string,
  args: JsonValue | undefined,
): RealmRefusal | undefined {
  if (!isJsonObjectValue(args)) {
    return undefined;
  }
  const hasOutputLog = "outputLog" in args;
  const hasPath = "path" in args;
  if (!(hasOutputLog || hasPath)) {
    return undefined;
  }
  let target = verb;
  if (typeof args.outputLog === "string") {
    target = args.outputLog;
  } else if (typeof args.path === "string") {
    target = args.path;
  }
  return {
    heldRealm,
    requiredMode: "host",
    target,
    howToGrant:
      "Browser grants cannot select host file output destinations; configure output logging from the local owner's Root Realm.",
  };
}

function modeRefusal(heldRealm: string, verb: string, access: VerbAccess): RealmRefusal {
  if (access.web === "control") {
    return {
      heldRealm,
      requiredMode: access.mode,
      target: verb,
      howToGrant: `Mint a browser control grant (instead of watch) to call ${verb}.`,
    };
  }
  return {
    heldRealm,
    requiredMode: "host",
    target: verb,
    howToGrant: `Run ${verb} from the local owner's Root Realm; browser grants do not forward it.`,
  };
}

/**
 * Structured K2 refusal for a browser frame that the gateway will not forward under `mode`,
 * or `undefined` when the frame may be forwarded.
 */
export function webFrameRefusal(payload: JsonValue, mode: WebAccessMode): RealmRefusal | undefined {
  const heldRealm = `web:${mode}`;
  if (!isJsonObjectValue(payload) || typeof payload.verb !== "string") {
    return {
      heldRealm,
      requiredMode: "observe",
      target: "frame",
      howToGrant: "Send a valid wire verb frame without an embedded token.",
    };
  }
  const verb: string = payload.verb;
  if ("token" in payload) {
    return {
      heldRealm,
      requiredMode: "host",
      target: verb,
      howToGrant: "Browser sessions cannot present raw daemon tokens; use the gateway invitation grant.",
    };
  }
  if (!isVerbName(verb)) {
    return {
      heldRealm,
      requiredMode: "host",
      target: verb,
      howToGrant: `Run extension verb ${verb} from the local owner's Root Realm instead of the browser gateway.`,
    };
  }
  const { access } = verbSpecOf(verb);
  if (access.callers === "hostOnly") {
    return {
      heldRealm,
      requiredMode: "host",
      target: verb,
      howToGrant: `Run host-only verb ${verb} from the local owner's Root Realm; browser grants never carry host consent.`,
    };
  }
  if ("launcher" in access) {
    return {
      heldRealm,
      requiredMode: access.mode,
      target: verb,
      howToGrant: `Launcher verb ${verb} requires an authenticated local pipe launcher, not a browser grant.`,
    };
  }
  const outputRefusal = outputDestinationRefusal(heldRealm, verb, payload.args);
  if (outputRefusal !== undefined) {
    return outputRefusal;
  }
  if (!isForwardedUnder(access, mode)) {
    return modeRefusal(heldRealm, verb, access);
  }
  return undefined;
}

/**
 * Whether the gateway forwards a browser's frame to the daemon, by the access the verb's row in the protocol's
 * table gives a browser: a watch grant sends observation verbs alone, a control grant the verbs a browser may
 * drive too. A verb the table does not name, an extension's included, is never forwarded, and neither is a frame
 * that carries a token of its own. `attach` is a control verb: a raw `watch` already gives the replay stream, and
 * read-only access must never rest on an input verb having no effect (docs/agent-integration.md, Attach streaming;
 * 22-remote-access.md).
 */
export function canForwardWebFrame(payload: JsonValue, mode: WebAccessMode): boolean {
  return webFrameRefusal(payload, mode) === undefined;
}
