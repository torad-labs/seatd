import type { ClientFailure } from "@seatd/client/client-failure";
import type { SeatdClient } from "@seatd/client/seatd-client";
import type { AttachAck } from "@seatd/protocol/messages.types";
import type { Result } from "@seatd/protocol/protocol-result";
import type { ResizeResult } from "@seatd/protocol/verb-results-seat-input";
import { readResizeResult } from "@seatd/protocol/verb-results-seat-input";
import { readAttachAck } from "@seatd/protocol/verb-results-streams";
import type { WorkspacePaneRect } from "@seatd/protocol/workspace-geometry";

interface WorkspaceViewportOptions {
  readonly rect: WorkspacePaneRect;
  readonly isReadOnly: boolean;
}
/** Watch geometry stays local even when its crop exceeds the program's canonical screen. */
function attachWorkspaceViewport(
  client: SeatdClient,
  options: WorkspaceViewportOptions,
): Promise<Result<AttachAck, ClientFailure>> {
  const { rect } = options;
  const viewport = { cols: rect.cols, rows: rect.rows };
  if (options.isReadOnly) {
    return client.call("watch", {
      args: { seat: rect.seat, viewport, inputModes: true },
      read: readAttachAck,
    });
  }
  return client.attach({ seat: rect.seat, viewport, shouldRestoreInputModes: true });
}
function resizeWorkspaceViewport(
  client: SeatdClient,
  options: WorkspaceViewportOptions & { readonly generation: number },
): Promise<Result<ResizeResult, ClientFailure>> {
  const { rect, generation } = options;
  if (options.isReadOnly) {
    return client.call("watchResize", {
      args: { seat: rect.seat, cols: rect.cols, rows: rect.rows, viewport: true },
      read: readResizeResult,
      localViewportGeneration: generation,
    });
  }
  return client.resize({
    seat: rect.seat,
    cols: rect.cols,
    rows: rect.rows,
    isViewport: true,
    localViewportGeneration: generation,
  });
}

export { attachWorkspaceViewport, resizeWorkspaceViewport };
