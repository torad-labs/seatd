import { isJsonObjectValue } from "@seatd/protocol/field-readers";
import type { PipeAction } from "@seatd/protocol/pipe-actions.types";
import type { AdapterCatalog } from "@seatd/protocol/pipe-interfaces.types";
import { SETUP_ACTION_FACT } from "../drivers/claude-catalog.policy.ts";
import type { DriverAction, DriverResult } from "../drivers/pipe-adapter.types.ts";

/* An action as its adapter is given it, and whether what the adapter says of it can be waited for. */

/** What each action that is about one thing names in its payload, which its target must be. */
const NAMES: ReadonlyMap<string, "turn" | "task"> = new Map([
  ["input", "turn"],
  ["interrupt", "turn"],
  ["steer", "turn"],
  ["cancelTurn", "turn"],
  ["stop_task", "task"],
]);

/** What an action's target is when only its id is known, as in a journal. */
function targetOf(
  kind: string,
  id: string,
): { readonly kind: "prompt" | "turn" | "task"; readonly id: string } {
  return { kind: NAMES.get(kind) ?? "prompt", id };
}

function targetMatchesPayload(
  kind: string,
  targetEntity: PipeAction["targetEntity"],
  payload: Record<string, unknown>,
): boolean {
  const names = NAMES.get(kind);
  if (names === undefined || targetEntity === undefined) {
    return true;
  }
  if (targetEntity.kind !== names) {
    return false;
  }
  const isAgentTurnTarget =
    (kind === "steer" || kind === "cancelTurn") && targetEntity.id === payload.turnActionId;
  return targetEntity.id === payload[names] || isAgentTurnTarget;
}

function driverAction(action: PipeAction, generation: number, owner: string): DriverAction | undefined {
  const { sender, id, payload, kind, targetEntity } = action;
  if (!isJsonObjectValue(payload)) {
    return undefined;
  }
  let name = kind;
  let actor = sender;
  if (kind === "answer_prompt" || kind === "answer_question") {
    if (
      targetEntity?.id !== payload.prompt ||
      (kind === "answer_prompt" && payload.decision !== "allow" && payload.decision !== "deny")
    ) {
      return undefined;
    }
    // A delegated delivery carries the owner’s exact approval. The action and
    // its outcome still name the delegate who delivered that decision.
    actor = owner;
    name = "question";
    if (kind === "answer_prompt") {
      name = "permission";
    }
  } else if (
    kind === "permission" ||
    kind === "question" ||
    !targetMatchesPayload(kind, targetEntity, payload)
  ) {
    return undefined;
  }
  return { actor, id, generation, name, payload, ...(sender !== actor && { deliveredBy: sender }) };
}

/** Whether an input that is only for a running turn is given to a program that can take one there. */
function canJoin({ name, payload }: DriverAction, { actions }: AdapterCatalog): boolean {
  const schema = actions[name];
  return name !== "input" || payload.turn === undefined || schema?.properties?.turn !== undefined;
}

// Executable adapters may return entry evidence in the action reply itself,
// or leave an uncertain write for a later observation to confirm.
function trackable(action: PipeAction, result: DriverResult): boolean {
  // A reply that already holds the program's word on its setup settles the action, and nothing more is waited for.
  if (result.facts.some((fact) => fact.name === SETUP_ACTION_FACT && fact.payload.action === action.id)) {
    return false;
  }
  if (result.outcome === "accepted") {
    return true;
  }
  if (action.kind !== "input" && action.kind !== "steer") {
    return false;
  }
  return (
    result.outcome === "uncertain" ||
    result.facts.some((fact) => fact.name === "input" && fact.payload.input === action.id)
  );
}

export { canJoin, driverAction, targetOf, trackable };
