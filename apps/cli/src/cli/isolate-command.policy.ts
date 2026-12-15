import type { JsonObject, JsonValue } from "@seatd/protocol/json-value.types";
import { err, ok, type Result } from "@seatd/protocol/protocol-result";
import { parseIsolationQuery, parseReconcile, parseSpawnIsolated } from "@seatd/protocol/verb-spawn-isolated";
import type { CommandTokens } from "./command-tokens.policy.ts";

const GRID = /^[1-9][0-9]*$/u;
interface IsolateCommand {
  readonly name: "isolate";
  readonly verb: "spawnIsolated" | "isolationStatus" | "isolationReconcile";
  readonly args: JsonObject;
}

function launchArgs(tokens: CommandTokens, seat: string): Result<IsolateCommand, string> {
  const args: Record<string, JsonValue> = { seat, detached: true, argv: tokens.tail ?? [] };
  for (const [flag, value] of tokens.values) {
    const field = flag.slice(2);
    if (field === "cols" || field === "rows") {
      if (!GRID.test(value)) {
        return err("expected a positive grid size");
      }
      args[field] = Number(value);
    } else {
      args[field] = value;
    }
  }
  if (tokens.switches.has("--remain-on-exit")) {
    args.remainOnExit = true;
  }
  return withEnvironment(args, tokens.repeatedValues.get("--env"));
}
function withEnvironment(
  args: Record<string, JsonValue>,
  entries: readonly string[] | undefined,
): Result<IsolateCommand, string> {
  if (entries !== undefined) {
    const env = new Map<string, string>();
    for (const entry of entries) {
      const index = entry.indexOf("=");
      if (index < 1 || env.has(entry.slice(0, index))) {
        return err("expected distinct KEY=VALUE assignments");
      }
      env.set(entry.slice(0, index), entry.slice(index + 1));
    }
    args.env = Object.fromEntries(env);
  }
  const parsed = parseSpawnIsolated(args);
  if (!parsed.ok) {
    return err(parsed.error.reason);
  }
  return ok({ name: "isolate", verb: "spawnIsolated", args });
}

function buildIsolate(tokens: CommandTokens): Result<IsolateCommand, string> {
  const [action, seat] = tokens.operands;
  if (tokens.operands.length > 2) {
    return err("too many operands");
  }
  if (action === "launch" && seat !== undefined) {
    return launchArgs(tokens, seat);
  }
  if (action !== "status" && action !== "reconcile") {
    return err("expected launch NAME, status or reconcile");
  }
  if (
    tokens.tail !== undefined ||
    tokens.repeatedValues.size > 0 ||
    tokens.switches.size > 0 ||
    [...tokens.values.keys()].some((key) => key !== "--resource")
  ) {
    return err("only launch takes program options");
  }
  const resourceId = tokens.values.get("--resource");
  const args: Record<string, string> = {};
  if (seat !== undefined) {
    args.seat = seat;
  }
  if (resourceId !== undefined) {
    args.resourceId = resourceId;
  }
  let verb: IsolateCommand["verb"] = "isolationStatus";
  let parse = parseIsolationQuery;
  if (action === "reconcile") {
    verb = "isolationReconcile";
    parse = parseReconcile;
  }
  const parsed = parse(args);
  if (!parsed.ok) {
    return err(parsed.error.reason);
  }
  return ok({ name: "isolate", verb, args });
}

export type { IsolateCommand };
export { buildIsolate };
