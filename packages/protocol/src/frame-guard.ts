import { isJsonObjectValue } from "./field-readers.ts";
import type { JsonObject, JsonValue } from "./json-value.types.ts";
import { MAX_JSON_DEPTH, MAX_JSON_NODES } from "./limits.ts";
import { err, ok, type Result } from "./protocol-result.ts";
import { isVerbName } from "./verbs.ts";

interface DepthNode {
  readonly node: JsonValue;
  readonly depth: number;
}

/**
 * The legacy tests presence with JS loose inequality against `undefined`, and `null` is loosely
 * equal to `undefined`, so a key explicitly set to `null` reads as absent. `{"verb":"write",
 * "args":null}` therefore passes the guard (`server/FrameGuard.kt:132,137,144`).
 */
function isAbsent(value: JsonValue | undefined): value is null | undefined {
  return value === undefined || value === null;
}

/** The violation a node breaks by its depth or by being one visit too many, when it breaks one. */
function budgetViolation(depth: number, visited: number): "depthExceeded" | "nodeBudgetExceeded" | undefined {
  if (depth > MAX_JSON_DEPTH) {
    return "depthExceeded";
  }
  if (visited > MAX_JSON_NODES) {
    return "nodeBudgetExceeded";
  }
  return undefined;
}

/** Enforce resource budgets without interpreting literal command arguments or unknown fields. */
function checkPayloadStructure(root: JsonObject): Result<void, GuardViolation> {
  const stack: DepthNode[] = [{ node: root, depth: 0 }];
  let visited = 0;
  for (let entry = stack.pop(); entry !== undefined; entry = stack.pop()) {
    visited += 1;
    const violation = budgetViolation(entry.depth, visited);
    if (violation !== undefined) {
      return err(violation);
    }
    let children: readonly (JsonValue | undefined)[] = [];
    if (Array.isArray(entry.node)) {
      children = entry.node;
    } else if (isJsonObjectValue(entry.node)) {
      children = Object.values(entry.node);
    }
    for (const node of children) {
      if (node !== undefined) {
        stack.push({ node, depth: entry.depth + 1 });
      }
    }
  }
  return ok(undefined);
}

/** A frame whose `verb` key is present: the verb must be registered and its `args`, when given, an object. */
function guardVerbFrame(
  payload: JsonObject,
  verb: JsonValue,
  isRegisteredVerb: (verb: string) => boolean,
): Result<GuardedFrame, GuardViolation> {
  if (typeof verb !== "string" || !isRegisteredVerb(verb)) {
    return err("unknownVerb");
  }
  const { args } = payload;
  if (isAbsent(args)) {
    return ok({ verb });
  }
  if (!isJsonObjectValue(args)) {
    return err("argsNotAnObject");
  }
  return ok({ verb, args });
}

/** Which rule a frame broke. Every one of them is answered on the wire with `MALFORMED`. */
type GuardViolation =
  | "notAnObject"
  | "depthExceeded"
  | "nodeBudgetExceeded"
  | "unknownVerb"
  | "argsNotAnObject"
  | "missingVerb";

/** A verb frame that passed the guard. */
interface GuardedFrame {
  readonly verb: string;
  readonly args?: JsonObject;
}

/**
 * Schema conformance on an already-decoded payload, run before any verb's own parser. The token
 * frame skips it (`server/SocketServer.kt:1607`). A verb is registered when `isRegisteredVerb`
 * says so: the core's verbs by default, and a daemon passes its running extensions' verbs as well
 * (docs/architecture.md section 6.3).
 */
function guardFrame(
  payload: JsonValue,
  isRegisteredVerb: (verb: string) => boolean = isVerbName,
): Result<GuardedFrame, GuardViolation> {
  if (!isJsonObjectValue(payload)) {
    return err("notAnObject");
  }

  const structure = checkPayloadStructure(payload);
  if (!structure.ok) {
    return err(structure.error);
  }

  const { verb } = payload;
  if (isAbsent(verb)) {
    return err("missingVerb");
  }
  return guardVerbFrame(payload, verb, isRegisteredVerb);
}

export type { GuardedFrame, GuardViolation };
export { guardFrame };
