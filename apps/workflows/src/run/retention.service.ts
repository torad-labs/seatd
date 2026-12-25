import { finishedBy, isNamedElsewhere, remove } from "../adapters/sqlite/finished-runs.sqlite.ts";
import type { WorkflowStore } from "../adapters/sqlite/workflows.sqlite.ts";
import type { Graph } from "./graph.types.ts";

/*
 * A finished run is kept for a week, as long as the daemon keeps a message that is over. Then it goes, unless the daemon
 * made a folder for a session of its. The run is the only record of where that folder is, and nothing here can tell
 * whether anybody has taken the work a session left in it, so the run and the folder both stay. The folder itself is
 * not looked at: it may be on a volume that is gone, or that hangs whoever asks.
 */

const DAY_MS = 86_400_000;
const KEPT_DAYS = 7;
const RUN_KEPT_MS: number = KEPT_DAYS * DAY_MS;
/** What the daemon calls the folder it makes for an isolated session. */
const MADE = /\/seatd-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;

/** Whether the daemon made a folder for one of its sessions, also for one that never ran. */
function hasOwnFolder(run: Graph): boolean {
  return run.effects.some(({ workspace = "", folder = "" }) => MADE.test(workspace) || MADE.test(folder));
}

/** Whether a step may have done something that no answer has settled since. */
function isUncertain(run: Graph): boolean {
  return run.effects.some(
    (effect) => effect.state === "uncertain" && run.activations[effect.activation]?.phase !== "accepted",
  );
}

/**
 * Removes a run that finished long enough ago and is not uncertain, referred to or the record of a folder, and says
 * whether there was one. It takes one at a time, since every other run is read for its journals while the steps under
 * way wait.
 */
function prune(store: WorkflowStore, now: number): boolean {
  for (const id of finishedBy(store.db, now - RUN_KEPT_MS)) {
    const run = store.read(id);
    const journals = run.effects.flatMap(({ journal }) => journal ?? []);
    if (
      !(
        isUncertain(run) ||
        hasOwnFolder(run) ||
        journals.some((path) => isNamedElsewhere(store.db, id, path))
      )
    ) {
      remove(store.db, id);
      return true;
    }
  }
  return false;
}

export { prune };
