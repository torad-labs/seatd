import { actionsOf } from "./capability-actions.policy.ts";
import { isToken } from "./expr.policy.ts";
import { compareKey } from "./field-schema.policy.ts";
import { deriveObjective } from "./objective.policy.ts";
import type {
  Capability,
  CheckObjective,
  Extension,
  ExtensionPort,
  ProgramPlan,
  RealmPolicy,
  Source,
} from "./program-data.types.ts";
import { stripCompilerLocations } from "./proposal.ts";
import { isRecord, positive } from "./schema.policy.ts";

const DEFAULT_CHILD_PORT_RESERVE_MS = 10_000;
const RESERVED_CHILD_ACTIONS: ReadonlySet<string> = new Set([
  "program.cancel",
  "interrupt",
  "stop_task",
  "answer_prompt",
  "answer_question",
  "reply_mcp",
  "mcp_status",
  "mcp_read_resource",
  "cancel_work",
  "drain",
]);

function isReservedChildAction(name: string): boolean {
  return RESERVED_CHILD_ACTIONS.has(name);
}

function requestsOf(objective: CheckObjective): number {
  return objective.contract?.limit ?? objective.criterion?.limit ?? 1;
}

interface ChildPortOptions {
  readonly actions?: readonly string[];
  readonly reserveMs?: number;
  readonly successor?: string;
  readonly realmPolicy?: RealmPolicy;
  readonly deniedPaths?: readonly string[];
  readonly isOpenTopology?: true;
}

type ExtensionBudgetEntry =
  | ExtensionPort
  | {
      readonly port: ExtensionPort;
      readonly count?: number;
      readonly maxBatchSlots?: number;
    };

interface ExtensionBudgetOptions {
  readonly extraProposals?: number;
  readonly extraChildren?: number;
  readonly extraActions?: number;
  readonly maxDepth?: number;
}

function isProgramPlan(candidate: unknown): candidate is ProgramPlan {
  return isRecord(candidate) && candidate.version === 2 && isRecord(candidate.objective);
}

function isSourceCandidate(candidate: unknown): candidate is Source {
  return (
    isRecord(candidate) &&
    typeof candidate.name === "string" &&
    Array.isArray(candidate.rules) &&
    Array.isArray(candidate.reducers) &&
    isRecord(candidate.initial)
  );
}

function childObjectiveOf(child: Source | ProgramPlan): CheckObjective {
  const cleaned = stripCompilerLocations(child);
  if (isProgramPlan(cleaned)) {
    return cleaned.objective;
  }
  if (!isSourceCandidate(cleaned)) {
    throw new Error("Expected a Source or ProgramPlan in childPort");
  }
  return deriveObjective(cleaned);
}

function addAllowedAction(allowed: Set<string>, action: string): void {
  if (!isReservedChildAction(action)) {
    allowed.add(action);
  }
}

function collectCapActions(cap: Capability, allowed: Set<string>): void {
  for (const action of actionsOf(cap)) {
    if (!isReservedChildAction(action)) {
      if (action.startsWith(`${cap.id}.`)) {
        allowed.add(action);
      } else {
        allowed.add(`${cap.id}.${action}`);
      }
    }
  }
}

function defaultActionsOf(goal: CheckObjective): string[] {
  const allowed = new Set<string>();
  for (const action of goal.endpoint?.actions ?? []) {
    addAllowedAction(allowed, action);
  }
  for (const cap of goal.caps ?? []) {
    collectCapActions(cap, allowed);
  }
  for (const nested of goal.extension?.ports ?? []) {
    for (const action of nested.actions) {
      addAllowedAction(allowed, action);
    }
  }
  return [...allowed].toSorted(compareKey);
}

function normalizeExplicitActions(id: string, actions: readonly string[]): string[] {
  if (!Array.isArray(actions)) {
    throw new Error(`${id}: expected an array of granted action names`);
  }
  const allowed = new Set<string>();
  for (const action of actions) {
    if (!isToken(action) || isReservedChildAction(action)) {
      throw new Error(`${id}: invalid granted action ${String(action)}`);
    }
    allowed.add(action);
  }
  return [...allowed].toSorted(compareKey);
}

/**
 * Builds a canonical `ExtensionPort` from a child `Source` or compiled `ProgramPlan`, stripping
 * compiler location tags and deriving the child's objective and allowed actions automatically.
 */
function childPort(id: string, child: Source | ProgramPlan, options?: ChildPortOptions): ExtensionPort {
  if (!isToken(id)) {
    throw new Error("Expected a named child port identifier");
  }
  const reserveMs = options?.reserveMs ?? DEFAULT_CHILD_PORT_RESERVE_MS;
  if (!positive(reserveMs)) {
    throw new Error(`${id}: expected a positive reserveMs`);
  }
  const goal = childObjectiveOf(child);
  let actions: string[];
  if (options?.actions === undefined) {
    actions = defaultActionsOf(goal);
  } else {
    actions = normalizeExplicitActions(id, options.actions);
  }
  return {
    id,
    child: goal,
    actions,
    reserveMs,
    ...(options?.successor !== undefined && { successor: options.successor }),
    ...(options?.realmPolicy !== undefined && { realmPolicy: options.realmPolicy }),
    ...(options?.deniedPaths !== undefined && { deniedPaths: [...options.deniedPaths] }),
    ...(options?.isOpenTopology === true && { isOpenTopology: true }),
  };
}

function requirePositiveInt(value: number | undefined, fallback: number, label: string): number {
  const resolved = value ?? fallback;
  if (!positive(resolved)) {
    throw new Error(`Expected a positive integer for ${label}`);
  }
  return resolved;
}

function requireNonNegativeInt(value: number | undefined, label: string): number {
  const resolved = value ?? 0;
  if (!Number.isSafeInteger(resolved) || resolved < 0) {
    throw new Error(`Expected a non-negative integer for ${label}`);
  }
  return resolved;
}

function unpackBudgetEntry(entry: ExtensionBudgetEntry): {
  readonly port: ExtensionPort;
  readonly count: number;
  readonly slots: number;
} {
  if ("port" in entry) {
    return {
      port: entry.port,
      count: requirePositiveInt(entry.count, 1, `${entry.port.id}.count`),
      slots: requirePositiveInt(entry.maxBatchSlots, 1, `${entry.port.id}.maxBatchSlots`),
    };
  }
  return { port: entry, count: 1, slots: 1 };
}

/**
 * Computes an exact `Extension` escrow declaration (`maxProposals`, `maxChildren`, `maxActions`,
 * `maxDepth`, `ports`) matching Seatd's static port verification and runtime escrow accounting.
 */
function extensionBudget(
  entries: readonly ExtensionBudgetEntry[],
  options?: ExtensionBudgetOptions,
): Extension {
  if (!Array.isArray(entries) || entries.length === 0) {
    throw new Error("Expected at least one extension port in extensionBudget");
  }
  const seen = new Set<string>();
  const ports: ExtensionPort[] = [];
  let maxProposals = requireNonNegativeInt(options?.extraProposals, "extraProposals");
  let maxChildren = requireNonNegativeInt(options?.extraChildren, "extraChildren");
  let maxActions = requireNonNegativeInt(options?.extraActions, "extraActions");
  let minDepth = 1;

  for (const entry of entries) {
    const { port, count, slots } = unpackBudgetEntry(entry);
    if (seen.has(port.id)) {
      throw new Error(`${port.id}: duplicate extension port in extensionBudget`);
    }
    seen.add(port.id);
    ports.push(port);
    const ownActions = requestsOf(port.child) + (port.child.duties?.length ?? 0);
    const nested = port.child.extension;
    maxProposals += count * (1 + slots * (nested?.maxProposals ?? 0));
    maxChildren += count * (1 + slots * (nested?.maxChildren ?? 0));
    maxActions += count * slots * (ownActions + (nested?.maxActions ?? 0));
    minDepth = Math.max(minDepth, 1 + (nested?.maxDepth ?? 0));
  }

  let maxDepth = minDepth;
  const requestedDepth = options?.maxDepth;
  if (requestedDepth !== undefined) {
    if (!positive(requestedDepth) || requestedDepth < minDepth) {
      throw new Error(`extensionBudget maxDepth (${requestedDepth}) is below required depth (${minDepth})`);
    }
    maxDepth = requestedDepth;
  }
  return { maxProposals, maxActions, maxChildren, maxDepth, ports };
}

export type { ChildPortOptions, ExtensionBudgetEntry, ExtensionBudgetOptions };
export { childPort, DEFAULT_CHILD_PORT_RESERVE_MS, extensionBudget };
