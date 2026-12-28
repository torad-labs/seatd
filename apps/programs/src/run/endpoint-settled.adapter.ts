import type { ManagedLaunch } from "@seatd/protocol/managed-pipes";
import { changed, checkTime, type Limit } from "./endpoint-wait.adapter.ts";
import { EndpointDeadlineError } from "./late-cleanup.policy.ts";
import { command } from "./managed.adapter.ts";

const RETIRE_POLL_MS = 50;

/** Reaping the launch scope changes the daemon inventory, not necessarily the
 * stream directory. Wake on directory writes and poll inventory until settled or deadline. */
async function confirmRetired(root: string, launch: ManagedLaunch, limit: Limit): Promise<void> {
  const { launchKey, directory } = launch;
  const inspectRetired = async (): Promise<true | undefined> => {
    const final = await command(root, { op: "inspect", launchKey }, limit);
    if (final.status === "settled") {
      return true;
    }
  };

  async function pollRetired(): Promise<void> {
    checkTime(limit);
    const stepDeadline = Math.min(limit.deadline, Date.now() + RETIRE_POLL_MS);
    try {
      await changed(directory, { ...limit, deadline: stepDeadline }, inspectRetired);
    } catch (error) {
      if (limit.signal.aborted || !(error instanceof EndpointDeadlineError)) {
        throw error;
      }
      if (Date.now() >= limit.deadline) {
        throw new EndpointDeadlineError(`No settlement receipt for ${launchKey}`, { cause: error });
      }
      return await pollRetired();
    }
  }

  await pollRetired();
}

export { confirmRetired };
