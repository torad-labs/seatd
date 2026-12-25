import { isFolderEmpty, isFolderGone } from "../adapters/host-files/workflow-files.adapter.ts";
import type { WorkflowStore } from "../adapters/sqlite/workflows.sqlite.ts";
import type { Graph } from "./graph.types.ts";

/*
 * A finished run is kept for a week, as long as the daemon keeps a message that is over. Then it goes, with the folders
 * the daemon made for its isolated sessions. The run is the only record of where those are, so it stays as long as one
 * of them does. Nothing here can tell whether anybody has taken what a session left in its folder, so only an empty
 * folder is removed: whoever collects the work empties or removes it.
 */

const DAY_MS = 86_400_000;
const KEPT_DAYS = 7;
const RUN_KEPT_MS: number = KEPT_DAYS * DAY_MS;
/** What the daemon calls the folder it makes for an isolated session. */
const MADE = /\/seatd-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;

function foldersOf(run: Graph): string[] {
  const folders = run.effects
    .filter(({ session = "" }) => run.plan.sessions[session]?.workspace === "isolated")
    .flatMap(({ workspace, folder }) => [workspace ?? [], folder ?? []].flat());
  return [...new Set(folders)].filter((path) => MADE.test(path));
}

/** Whether a step may have done something that no answer has settled since. */
function isUncertain(run: Graph): boolean {
  return run.effects.some(
    (effect) => effect.state === "uncertain" && run.activations[effect.activation]?.phase !== "accepted",
  );
}

/**
 * Removes a run that finished long enough ago and is not uncertain, referred to or the record of work, and says whether
 * there was one. It takes one at a time, since every other run is read for its paths while the steps under way wait.
 */
function prune(store: WorkflowStore, now: number): boolean {
  for (const id of store.finishedBy(now - RUN_KEPT_MS)) {
    const run = store.read(id);
    const folders = foldersOf(run);
    const places = [...folders, ...run.effects.flatMap(({ journal }) => journal ?? [])];
    // The folders first: most runs that stay do so for the work in them, and the other runs take long to read.
    if (
      !isUncertain(run) &&
      folders.every(isFolderEmpty) &&
      !places.some((path) => store.isNamedElsewhere(id, path))
    ) {
      const left = folders.filter((path) => !isFolderGone(path));
      if (left.length === 0) {
        store.remove(id);
        return true;
      }
    }
  }
  return false;
}

export { prune };
