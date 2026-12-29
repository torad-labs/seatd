import type { DrainReport } from "@seatd/protocol/pipe-actions.types";

type Activity = "turn" | "prompt" | "deferred" | "task" | "subagent" | "child";
interface ActivityEdge {
  readonly generation: number;
  readonly kind: Activity;
  readonly id: string;
  readonly phase: "open" | "closed";
}
interface DrainState {
  readonly generation: number;
  readonly active: readonly ActivityEdge[];
}
function observe(state: DrainState, edge: ActivityEdge): DrainState {
  if (edge.generation !== state.generation) {
    return state;
  }
  const remaining = state.active.filter((row) => row.kind !== edge.kind || row.id !== edge.id);
  if (edge.phase === "open") {
    remaining.push(edge);
  }
  return { ...state, active: remaining };
}
/**
 * Whether a turn is open, when that can be told: an open turn is one; with nothing deferred and nothing in transport
 * there is none. Otherwise a turn may be about to open, or the adapter follows no turns, and nothing is said.
 */
function openTurn(state: DrainState, isClear: boolean): Pick<DrainReport, "isTurnOpen"> {
  if (state.active.some((row) => row.kind === "turn")) {
    return { isTurnOpen: true };
  }
  if (isClear && !state.active.some((row) => row.kind === "deferred")) {
    return { isTurnOpen: false };
  }
  return {};
}
function barriers(state: DrainState, hasPending: boolean): DrainReport {
  const transport = !hasPending;
  const settlement =
    transport && !state.active.some((row) => ["turn", "prompt", "deferred"].includes(row.kind));
  const handover = settlement && state.active.length === 0;
  return { transport, settlement, handover, ...openTurn(state, transport) };
}

export type { ActivityEdge, DrainState };
export { barriers, observe };
