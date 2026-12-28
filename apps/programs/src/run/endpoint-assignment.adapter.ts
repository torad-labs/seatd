import type { SeatdClient } from "@seatd/client/seatd-client";
import { type FleetTask, readFleetReply } from "@seatd/protocol/fleet";
import type { ManagedLaunch } from "@seatd/protocol/managed-pipes";
import { withDaemon } from "./daemon-connection.adapter.ts";
import type { Limit } from "./endpoint-wait.adapter.ts";
import { command } from "./managed.adapter.ts";

function active(task: FleetTask, row: ManagedLaunch, id: string): void {
  if (
    task.id !== id ||
    task.seatId !== row.episode ||
    task.seat !== row.seat ||
    !["assigned", "working"].includes(task.state) ||
    task.attempt !== (row.assignment?.attempt ?? 1)
  ) {
    throw new Error("Endpoint assignment is no longer active");
  }
}

type Assignment = NonNullable<ManagedLaunch["assignment"]>;

function assignmentOf(root: string, { id, attempt }: Assignment, limit?: Limit): Promise<FleetTask> {
  async function show(client: SeatdClient): Promise<FleetTask> {
    const args = { action: "show", id, attempt } as const;
    const reply = await client.call("fleet", { args, read: readFleetReply });
    if (!reply.ok) {
      throw new Error("Cannot verify endpoint assignment");
    }
    const value: { readonly task: FleetTask } | { readonly cursor: string } = reply.value;
    if (!("task" in value) || value.task.id !== id || value.task.attempt !== attempt) {
      throw new Error("Missing endpoint assignment");
    }
    return value.task;
  }
  return withDaemon(root, show, limit);
}

async function verifyAssignment(
  root: string,
  row: ManagedLaunch,
  assignment: Assignment,
  limit: Limit,
): Promise<void> {
  active(await assignmentOf(root, assignment, limit), row, assignment.id);
}

async function archiveAssignment(
  root: string,
  row: ManagedLaunch,
  limit: Limit,
): Promise<string | undefined> {
  const { assignment, episode } = row;
  if (assignment === undefined || episode === undefined) {
    return episode;
  }
  // Closed attempts can keep their pre-adoption seat ID. The daemon checks the
  // immutable episode chain on archive, including replay after a lost reply.
  const task = await assignmentOf(root, assignment, limit);
  if (task.seat !== row.seat) {
    throw new Error("Endpoint assignment changed");
  }
  let currentEpisode = episode;
  if (!["failed", "verified", "cancelled", "reported"].includes(task.state)) {
    if (task.seatId !== episode) {
      const lineage = await command(root, { op: "lineage", episode }, limit);
      if (lineage.launchKey !== row.launchKey || lineage.episode !== task.seatId) {
        throw new Error("Endpoint episode changed");
      }
      currentEpisode = lineage.episode;
    }
    await command(root, { op: "cancel", ...assignment, episode: currentEpisode }, limit);
  }
  await command(root, { op: "archive", ...assignment, episode: currentEpisode }, limit);
  return currentEpisode;
}

export { active, archiveAssignment, verifyAssignment };
