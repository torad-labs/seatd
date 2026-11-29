import type { SeatdClient } from "@seatd/client/seatd-client";
import type { JsonValue } from "@seatd/protocol/json-value.types";
import { activityOfRow } from "@seatd/protocol/verb-results-roster";
import { readWorkspaceListResult, readWorkspaceResult } from "@seatd/protocol/verb-workspace";
import type { Workspace } from "@seatd/protocol/workspace.types";
import type { Look } from "../style/look.policy.ts";
import type { Block } from "../style/rich-line.types.ts";
import type { WorkspaceCommand } from "./workspace-command.policy.ts";
import { workspaceDoneBlock, workspaceListBlock, workspaceShowBlock } from "./workspace-report.policy.ts";
import { panesOf } from "./workspace-view.policy.ts";

/** Each listed workspace read whole, so its windows can be shown; one that cannot be read is left out. */
async function workspacesOf(client: SeatdClient, ids: readonly string[]): Promise<Map<string, Workspace>> {
  const found = new Map<string, Workspace>();
  const reads = await Promise.all(ids.map((id) => client.workspaceGet(id)));
  for (const read of reads) {
    if (read.ok) {
      found.set(read.value.workspace.id, read.value.workspace);
    }
  }
  return found;
}

/** What each seat in the workspace is doing, as the seat list says; unknown for all when the list cannot be read. */
async function activitiesOf(client: SeatdClient, workspace: Workspace): Promise<Map<string, string>> {
  const listed = await client.list();
  if (listed.ok) {
    return new Map(listed.value.seats.map((row) => [row.seat, activityOfRow(row)]));
  }
  const seats = workspace.windows.flatMap((window) => panesOf(window.root).map((pane) => pane.seat));
  return new Map(seats.map((seat) => [seat, "unknown"]));
}

/** What a workspace action prints for a person: the list, the diagrams, or the line of what it did. */
export async function workspaceHumanBlock(input: {
  readonly command: WorkspaceCommand;
  readonly result: JsonValue;
  readonly client: SeatdClient;
  readonly look: Look;
}): Promise<Block> {
  const { command, result, client, look } = input;
  const listed = readWorkspaceListResult(result);
  if (command.action === "list" && listed.ok) {
    const summaries = listed.value.workspaces;
    const found = await workspacesOf(
      client,
      summaries.map((summary) => summary.id),
    );
    return workspaceListBlock({ summaries, found, look });
  }
  const one = readWorkspaceResult(result);
  if (command.action === "show" && one.ok) {
    const { workspace } = one.value;
    return workspaceShowBlock({ workspace, activities: await activitiesOf(client, workspace), look });
  }
  let workspace: Workspace | undefined;
  if (one.ok) {
    ({ workspace } = one.value);
  }
  return workspaceDoneBlock({ command, workspace, look });
}
