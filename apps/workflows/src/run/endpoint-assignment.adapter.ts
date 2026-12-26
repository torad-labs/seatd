import { connectToDaemon } from "@seatd/client/fleet-connection";
import { type FleetTask, readFleetReply } from "@seatd/protocol/fleet";
import type { ManagedLaunch } from "@seatd/protocol/managed-pipes";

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

async function verifyAssignment(
  root: string,
  row: ManagedLaunch,
  id: string,
  attempt: number,
): Promise<void> {
  const link = await connectToDaemon({ rootFlag: root, env: {} });
  if (!link.ok) {
    throw new Error("Endpoint assignment unavailable");
  }
  try {
    const args = { action: "show", id, attempt } as const;
    const reply = await link.value.call("fleet", { args, read: readFleetReply });
    if (!reply.ok) {
      throw new Error("Cannot verify endpoint assignment");
    }
    const value: { readonly task: FleetTask } | { readonly cursor: string } = reply.value;
    if (!("task" in value)) {
      throw new Error("Missing endpoint assignment");
    }
    active(value.task, row, id);
  } finally {
    link.value.close();
  }
}

export { active, verifyAssignment };
