import type { ManagedLaunch } from "@seatd/protocol/managed-pipes";
import type { WorkflowStore } from "../adapters/sqlite/workflows.sqlite.ts";
import { stopRun } from "./graph.machine.ts";
import type { Effect, Graph } from "./graph.types.ts";
import { command, DaemonRefusal, templateOf } from "./managed.adapter.ts";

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
  const { group } = run.plan;
  try {
    return await command(place.root, templateOf(run, effect));
  } catch (error) {
    if (group === undefined || !(error instanceof DaemonRefusal) || !error.isMalformed) {
      throw error;
    }
    const reason = `no session can start in group ${JSON.stringify(group)}: ${error.message}`;
    place.store.update(run.id, (graph) => stopRun(graph, { status: "abort", reason }));
    return undefined;
  }
}

export { launched };
