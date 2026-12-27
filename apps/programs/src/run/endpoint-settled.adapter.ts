import type { ManagedLaunch } from "@seatd/protocol/managed-pipes";
import { changed, type Limit } from "./endpoint-wait.adapter.ts";
import { command } from "./managed.adapter.ts";

/** Reaping the launch scope changes the daemon inventory, not necessarily the
 * stream directory. Reconcile once at the cleanup boundary even without a write. */
async function confirmRetired(root: string, launch: ManagedLaunch, limit: Limit): Promise<void> {
  const { launchKey, directory } = launch;
  const inspectRetired = async (): Promise<true | undefined> => {
    const final = await command(root, { op: "inspect", launchKey }, limit);
    if (final.status === "settled") {
      return true;
    }
  };
  const reserveMs = 500;
  const wake = { ...limit, deadline: limit.deadline - reserveMs };
  try {
    await changed(directory, wake, inspectRetired);
  } catch (error) {
    if (limit.signal.aborted || Date.now() < wake.deadline) {
      throw error;
    }
    if (!(await inspectRetired())) {
      throw new Error(`No settlement receipt for ${launchKey}`, { cause: error });
    }
  }
}

export { confirmRetired };
