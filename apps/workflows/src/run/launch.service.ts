import { encodeFrame } from "@seatd/protocol/frame-codec";
import { MANAGED_CAPABILITY, type ManagedLaunch, parseManagedRequest } from "@seatd/protocol/managed-pipes";
import type { WorkflowStore } from "../adapters/sqlite/workflows.sqlite.ts";
import { stopRun } from "./graph.machine.ts";
import type { Effect, Graph } from "./graph.types.ts";
import { command, DaemonRefusal, templateOf } from "./managed.adapter.ts";

function isGroupRefusal(request: ReturnType<typeof templateOf>, error: unknown): error is DaemonRefusal {
  if (request.group === undefined || !(error instanceof DaemonRefusal) || !error.isMalformed) {
    return false;
  }
  if (error.message === `daemon does not advertise ${MANAGED_CAPABILITY.launch}`) {
    return false;
  }
  const { group: _group, ...ungrouped } = request;
  return parseManagedRequest(ungrouped).ok && encodeFrame({ verb: "managedPipe", args: ungrouped }).ok;
}

function mismatchReason(run: Graph, receipt: ManagedLaunch): string {
  if (receipt.group !== run.plan.group) {
    return `session was not started in group ${JSON.stringify(run.plan.group ?? "none")}`;
  }
  return "session does not provide the required interfaces or actions";
}

/**
 * Launches the effect's session in the run's group, or answers undefined once it has ended the run. A daemon that
 * cannot place one session in the group would refuse all of the run's, a resolver's too, however often they were asked
 * for. So the run says why and ends, and never starts one outside the group.
 */
async function launched(
  place: { readonly store: WorkflowStore; readonly root: string },
  run: Graph,
  effect: Effect,
): Promise<ManagedLaunch | undefined> {
  const request = templateOf(run, effect);
  try {
    return await command(place.root, request);
  } catch (error) {
    if (!isGroupRefusal(request, error)) {
      throw error;
    }
    const reason = `no session can start in group ${JSON.stringify(request.group)}: ${error.message}`;
    place.store.update(run.id, (graph) => stopRun(graph, { status: "abort", reason }));
    return undefined;
  }
}

export { launched, mismatchReason };
