import { messageOf } from "@seatd/protocol/thrown-error";
import { mcpStatusResponse } from "./acp-control-frames.policy.ts";
import { sdkListingOf } from "./acp-mcp-listing.service.ts";
import { readMcpStatus } from "./acp-mcp-readback.service.ts";
import { unreachedRowsOf } from "./acp-mcp-status.policy.ts";
import type { AppliedMcpServer } from "./acp-mcp-status.types.ts";
import { type AcpSessionState, mcpViewOf, ownServersOf } from "./acp-session-mcp.service.ts";

/*
 * Desktop's Connectors for a session on `agy`: reads `agy`'s catalog for every server the session and `agy`'s own
 * config name, and answers `mcp_status` with the rows `acp-mcp-status.policy.ts` makes of it, read back each time
 * Desktop asks, since `agy` connects some servers after the request that handed them over has been answered.
 */

const NOT_RUNNING = "agy is not running";

/**
 * The session's servers read back against the live `agy`. With none, no server is connected: each that is not off
 * has failed, with why `agy` is not there. Never pending, since Desktop asks again for as long as a row is.
 */
async function readSessionMcpStatus(state: AcpSessionState): Promise<readonly AppliedMcpServer[]> {
  const { live } = state;
  if (live === undefined) {
    const error = state.unusableReason ?? NOT_RUNNING;
    return unreachedRowsOf(state.appliedMcp, { own: ownServersOf(state), error });
  }
  const manifests = new Map(state.previousSdkManifests ?? state.sdkManifests);
  for (const { name, transport } of state.appliedMcp) {
    if (transport === "sdk") {
      manifests.set(name, {
        initializeResult: manifests.get(name)?.initializeResult,
        toolsListResult: sdkListingOf(state, name)?.toolsListResult,
      });
    }
  }
  return await readMcpStatus(state.deps, {
    ...mcpViewOf(state),
    watches: live.mcpWatches,
    ownWatch: live.ownMcpWatch,
    manifests,
    isDescribed: true,
  });
}

async function writeMcpStatus(state: AcpSessionState, { requestId }: { requestId: string }): Promise<void> {
  // What agy has written of the transcript is read first, as for get_context_usage, so the answer follows it.
  await state.wakeup?.reconcileNow().catch((error: unknown): void => {
    state.deps.log(`seatd-pipe: could not reconcile before mcp_status: ${messageOf(error)}`);
  });
  if (state.isClosed) {
    return;
  }
  const rows = await readSessionMcpStatus(state);
  if (state.isClosed) {
    return;
  }
  state.deps.writeLine(mcpStatusResponse(requestId, rows));
}

export { readSessionMcpStatus, writeMcpStatus };
