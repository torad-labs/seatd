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

function barriers({ active }: DrainState, hasPending: boolean): DrainReport {
  const transport = !hasPending;
  const isTurnOpen = active.some((row) => row.kind === "turn");
  // Pending or deferred input can still open a turn. Only report a closed turn once both are clear.
  const isClear = transport && !active.some((row) => row.kind === "deferred");
  const settlement = isClear && !isTurnOpen && !active.some((row) => row.kind === "prompt");
  const handover = settlement && active.length === 0;
  return { transport, settlement, handover, ...((isTurnOpen || isClear) && { isTurnOpen }) };
}

export type { ActivityEdge, DrainState };
export { barriers, observe };
