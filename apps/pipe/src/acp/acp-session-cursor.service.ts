import type { AcpSessionMapping } from "./acp.types.ts";
import { describeError } from "./acp-error.policy.ts";
import type { LiveSession } from "./acp-open.service.ts";
import type { AcpSessionState } from "./acp-session-mcp.service.ts";

/*
 * The one place every delivery-cursor write goes: a self-turn ending, a prompt's place at open, a turn's end, a
 * flushed step. While one `agy` generation is being adopted, those writes land in that generation's stage instead
 * of the durable map; adoption publishes the newest staged cursor once it succeeds, and discards it after a failed
 * adoption's teardown. Normal turns keep their behaviour: no stage is set, so they write the map directly.
 */

/** The mapping the adopting generation owes now; none when its stage already holds one. */
function advanceSessionCursor(state: AcpSessionState, live: LiveSession): Promise<void> | undefined {
  const entry: AcpSessionMapping = {
    agySessionId: live.acpSessionId,
    lastSyncedUuid: live.drawer.parentUuid,
  };
  const stage = state.sessionMapStage;
  if (stage !== undefined && stage.live === live) {
    stage.latest = entry;
    return undefined;
  }
  return state.deps.sessionMap?.write(live.sessionId, entry);
}

/** Advances the cursor where it applies, logging a write failure; normal turns and adoptions share one path. */
async function writeSessionCursor(state: AcpSessionState, live: LiveSession): Promise<void> {
  try {
    await advanceSessionCursor(state, live);
  } catch (error: unknown) {
    state.deps.log(`seatd-pipe: session map write failed: ${describeError(error)}`);
  }
}

export { advanceSessionCursor, writeSessionCursor };
