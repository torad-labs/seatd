import {
  MANAGED_UNKNOWN_BUNDLE,
  MANAGED_UNKNOWN_LAUNCH,
  type ManagedLaunch,
} from "@seatd/protocol/managed-pipes";
import { archiveAssignment } from "./endpoint-assignment.adapter.ts";
import { identities, owned, type Spec } from "./endpoint-identity.policy.ts";
import { changed, checkTime, type Limit } from "./endpoint-wait.adapter.ts";
import { EndpointDeadlineError } from "./late-cleanup.policy.ts";
import { command, DaemonRefusal } from "./managed.adapter.ts";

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

async function retireEndpoint(
  root: string,
  spec: Spec,
  signal: AbortSignal,
  cleanupMs = spec.endpoint.cleanupMs,
): Promise<void> {
  const { bundle, launchKey } = identities(spec);
  const limit = { signal, deadline: Date.now() + cleanupMs };
  try {
    await command(root, { op: "release", bundle }, limit);
  } catch (error) {
    if (!(error instanceof DaemonRefusal && error.message === MANAGED_UNKNOWN_BUNDLE)) {
      throw error;
    }
  }
  let row: ManagedLaunch;
  try {
    row = await command(root, { op: "inspect", launchKey }, limit);
  } catch (error) {
    if (error instanceof DaemonRefusal && error.message === MANAGED_UNKNOWN_LAUNCH) {
      return;
    }
    throw error;
  }
  owned(spec, row);
  if (row.episode === undefined && row.status !== "failed") {
    row = await changed(row.directory, limit, async () => {
      const observed = await command(root, { op: "inspect", launchKey }, limit);
      owned(spec, observed);
      if (observed.episode === undefined && observed.status !== "failed") {
        return;
      }
      return observed;
    });
  }
  if (row.status === "failed") {
    return;
  }
  const { episode } = row;
  if (episode === undefined) {
    throw new Error("Endpoint registration still in progress");
  }
  const activeEpisode = (await archiveAssignment(root, row, limit)) ?? episode;
  const retired = await command(root, { op: "retire", launchKey, episode: activeEpisode }, limit);
  if (retired.status !== "settled") {
    await confirmRetired(root, retired, limit);
  }
}

export { confirmRetired, retireEndpoint };
