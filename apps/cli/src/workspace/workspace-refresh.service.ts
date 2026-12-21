import type { ClientFailure } from "@seatd/client/client-failure";
import type { SeatdClient } from "@seatd/client/seatd-client";
import { ok, type Result } from "@seatd/protocol/protocol-result";
import type { Workspace } from "@seatd/protocol/workspace.types";
import type { WorkspaceViews } from "./workspace-views.service.ts";

interface WorkspaceRefreshOptions {
  readonly client: SeatdClient;
  readonly workspaceId: string;
  readonly views: WorkspaceViews;
  readonly state: { readonly hasEnded: boolean };
  open(): Promise<SeatdClient>;
  connected(client: SeatdClient): void;
}
/** Every awaited boundary can outlive this viewer; an ended viewer never returns a snapshot to adopt. */
async function refreshWorkspace(
  options: WorkspaceRefreshOptions,
): Promise<Result<Workspace, ClientFailure> | undefined> {
  let { client } = options;
  if (!client.isOpen) {
    client = await options.open();
    if (options.state.hasEnded) {
      client.close();
      return undefined;
    }
    options.connected(client);
  }
  const result = await client.workspaceGet(options.workspaceId);
  if (options.state.hasEnded) {
    return undefined;
  }
  if (!result.ok) {
    return result;
  }
  await options.views.activity.observe(client);
  if (options.state.hasEnded) {
    return undefined;
  }
  return ok(result.value.workspace);
}
function isDeletedWorkspace(error: ClientFailure): boolean {
  return (
    error.kind === "refused" && error.error === "MALFORMED" && error.reason === "workspace does not exist"
  );
}

export { isDeletedWorkspace, refreshWorkspace };
