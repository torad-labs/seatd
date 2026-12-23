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
function barriers(state: DrainState, hasPending: boolean): DrainReport {
  const transport = !hasPending;
  const settlement =
    transport && !state.active.some((row) => ["turn", "prompt", "deferred"].includes(row.kind));
  return { transport, settlement, handover: settlement && state.active.length === 0 };
}

export type { ActivityEdge, DrainState };
export { barriers, observe };
