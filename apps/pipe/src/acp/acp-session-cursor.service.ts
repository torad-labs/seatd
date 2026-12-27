import type { AcpSessionMapping } from "./acp.types.ts";
import { describeError } from "./acp-error.policy.ts";
import type { LiveSession } from "./acp-open.service.ts";
import { pendingHistoryOf } from "./acp-pinned-servers.policy.ts";
import type { AcpSessionState } from "./acp-session-mcp.service.ts";

/*
 * The one place every delivery-cursor write goes: a self-turn ending, a prompt's place at open, a turn's end, a
 * flushed step. While one `agy` generation is being adopted, those writes land in that generation's stage instead
 * of the durable map; adoption publishes the newest staged cursor once it succeeds, and discards it after a failed
 * adoption's teardown. Normal turns keep their behaviour: no stage is set, so they write the map directly.
 */

/** The mapping the adopting generation owes now; none when its stage already holds one. */
function advanceSessionCursor(state: AcpSessionState, live: LiveSession): Promise<void> | undefined {
  const { pendingHistoryAfter } = live;
  const entry: AcpSessionMapping = {
    agySessionId: live.agySessionId,
    lastSyncedUuid: live.drawer.parentUuid,
    ...pendingHistoryOf(pendingHistoryAfter),
  };
  const stage = state.sessionMapStage;
  if (stage !== undefined) {
    // Another generation is adopting: a late write from a discarded generation must not touch the durable map.
    if (stage.live === live) {
      stage.latest = entry;
    }
    return undefined;
  }
  // Only the generation holding `live` may advance the durable map; a discarded generation's late write is dropped.
  if (state.live !== live) {
    return undefined;
  }
  return state.deps.sessionMap?.write(live.sessionId, entry);
}

function logCursorWriteFailure(state: AcpSessionState, error: unknown): void {
  state.deps.log(`seatd-pipe: session map write failed: ${describeError(error)}`);
}

/**
 * Advances the cursor where it applies, logging a write failure; normal turns and adoptions share one path.
 * Synchronous: the write's rejection is handled here, so callers never float a promise.
 */
function writeSessionCursor(state: AcpSessionState, live: LiveSession): void {
  let write: Promise<void> | undefined;
  try {
    write = advanceSessionCursor(state, live);
  } catch (error: unknown) {
    logCursorWriteFailure(state, error);
    return;
  }
  write?.catch((error: unknown) => {
    logCursorWriteFailure(state, error);
  });
}

export { advanceSessionCursor, writeSessionCursor };
