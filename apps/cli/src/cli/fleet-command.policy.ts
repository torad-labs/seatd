import { type FleetRequest, parseFleetRequest } from "@seatd/protocol/fleet";
import type { JsonObject, JsonValue } from "@seatd/protocol/json-value.types";
import { err, ok, type Result } from "@seatd/protocol/protocol-result";
import type { CommandTokens } from "./command-tokens.policy.ts";

type LocalOperation =
  | { readonly kind: "changes"; readonly repos: readonly string[]; readonly shouldDiff: boolean }
  | { readonly kind: "review"; readonly repo: string; readonly check?: string }
  | { readonly kind: "follow" };

interface FleetRequestCommand {
  readonly local?: LocalOperation;
  readonly name: "fleet";
  readonly request: FleetRequest;
  readonly isAttention: boolean;
  readonly isCurrent?: undefined;
}

/** `fleet current`: the seat's own read-only view. It has no target, no argument and no request to build. */
interface FleetCurrentCommand {
  readonly name: "fleet";
  readonly isCurrent: true;
}

type FleetCommand = FleetRequestCommand | FleetCurrentCommand;

const COMMIT = /^[a-f0-9]{7,64}$/iu;

function isCommitArtifact(artifact: string): boolean {
  return COMMIT.test(artifact);
}

const WATCH_MS = 25_000;
const DECIMAL = /^[1-9][0-9]*$/u;
const UPDATES: ReadonlyMap<string, string> = new Map([
  ["approve-budget", "budgetTokens"],
  ["dispatch", "text"],
  ["work", ""],
  ["show", ""],
  ["block", "reason"],
  ["report", "artifact"],
  ["verify", "verifier"],
  ["fail", "reason"],
  ["retry", "seat"],
  ["cancel", ""],
  ["archive", ""],
]);

function assignment(tokens: CommandTokens): JsonObject | undefined {
  const [, id = "", seat = "", goal = "", criteria = "", extra] = tokens.operands;
  if (extra !== undefined) {
    return undefined;
  }
  const args: Record<string, JsonValue> = { action: "assign", id, seat, goal, criteria };
  const parent = tokens.values.get("--parent");
  const dependencies = tokens.values.get("--depends-on");
  const budget = tokens.values.get("--budget-tokens");
  if (parent !== undefined) {
    args.parent = parent;
  }
  if (dependencies !== undefined) {
    args.dependsOn = dependencies.split(",");
  }
  if (budget !== undefined) {
    if (!DECIMAL.test(budget)) {
      return undefined;
    }
    args.budgetTokens = Number(budget);
  }
  return args;
}

function update(words: readonly string[]): JsonObject | undefined {
  const [action = "", id, attempt = "", value, extra] = words;
  const field = UPDATES.get(action);
  if (field === undefined || id === undefined || !DECIMAL.test(attempt) || extra !== undefined) {
    return undefined;
  }
  const args = { action, id, attempt: Number(attempt) };
  if (field === "" && value === undefined) {
    return args;
  }
  if (field === "budgetTokens") {
    if (value === undefined || !DECIMAL.test(value)) {
      return undefined;
    }
    return { ...args, budgetTokens: Number(value) };
  }
  if (field !== "" && value !== undefined) {
    return { ...args, [field]: value };
  }
  return undefined;
}

function localOperation(tokens: CommandTokens): LocalOperation | undefined {
  const [action, , attempt, text] = tokens.operands;
  if (action === "watch" && tokens.switches.has("--follow")) {
    return { kind: "follow" };
  }
  const repos = tokens.repeatedValues.get("--repo") ?? [];
  const [repo] = repos;
  if (
    action === "changes" &&
    tokens.operands.length === 1 &&
    repos.length > 0 &&
    repos.every((path) => path.trim() !== "") &&
    tokens.values.size === 0 &&
    !tokens.switches.has("--follow")
  ) {
    return { kind: "changes", repos, shouldDiff: tokens.switches.has("--diff") };
  }
  const check = tokens.values.get("--check");
  if (
    action === "review" &&
    attempt !== undefined &&
    text === undefined &&
    repo !== undefined &&
    repos.length === 1 &&
    [...tokens.values.keys()].every((key) => key === "--check")
  ) {
    return { kind: "review", repo, ...(check !== undefined && { check }) };
  }
  return undefined;
}

function requestOf(tokens: CommandTokens, local: LocalOperation | undefined): JsonObject | undefined {
  const [action = "list", after, extra] = tokens.operands;
  if (local?.kind === "changes") {
    return { action: "snapshot" };
  }
  if (tokens.switches.has("--diff") || (action !== "watch" && tokens.switches.size > 0)) {
    return undefined;
  }
  if (local?.kind === "review") {
    return update(["show", after ?? "", extra ?? ""]);
  }
  if (tokens.repeatedValues.size > 0) {
    return undefined;
  }
  if (action === "assign" && !tokens.values.has("--check")) {
    return assignment(tokens);
  }
  if (tokens.values.size > 0) {
    return undefined;
  }
  if (action === "watch" && after !== undefined && extra === undefined) {
    return { action, after, timeoutMs: WATCH_MS };
  }
  if (["list", "attention", "watch"].includes(action) && after === undefined) {
    return { action: "snapshot" };
  }
  return update(tokens.operands);
}

function hasNoOtherWords(tokens: CommandTokens): boolean {
  return (
    tokens.operands.length === 1 &&
    tokens.values.size === 0 &&
    tokens.repeatedValues.size === 0 &&
    tokens.switches.size === 0
  );
}

export type { FleetCommand, FleetCurrentCommand };
export { isCommitArtifact };

export function buildFleet(tokens: CommandTokens): Result<FleetCommand, string> {
  if (tokens.operands[0] === "current") {
    if (!hasNoOtherWords(tokens)) {
      return err("fleet current takes no arguments or flags; it reads this seat's own assignment");
    }
    return ok({ name: "fleet", isCurrent: true });
  }
  const local = localOperation(tokens);
  const request = requestOf(tokens, local);
  if (request === undefined) {
    return err("unexpected fleet arguments; see seatd help fleet");
  }
  const parsed = parseFleetRequest(request);
  if (!parsed.ok) {
    return err(parsed.error.reason);
  }
  return ok({
    name: "fleet",
    ...(local !== undefined && { local }),
    request: parsed.value,
    isAttention: tokens.operands[0] === "attention",
  });
}
