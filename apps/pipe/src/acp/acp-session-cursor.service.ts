import type { AcpSessionMapping } from "./acp.types.ts";
import { describeError } from "./acp-error.policy.ts";
import type { LiveSession } from "./acp-open.service.ts";
import { pendingHistoryOf } from "./acp-pinned-servers.policy.ts";
import { type AcpSessionState, trackImmediate } from "./acp-session-mcp.service.ts";

/*
 * The one place every delivery-cursor write goes: a self-turn ending, a prompt's place at open, a turn's end, a
 * flushed step. While one `agy` generation is being adopted, those writes land in that generation's stage instead
 * of the durable map; adoption publishes the newest staged cursor once it succeeds, and discards it after a failed
 * adoption's teardown. Normal turns keep their behaviour: no stage is set, so they write the map directly.
 *
 * The cursor is the last row the transcript holds once the rows queued before the write are in it. A row becomes the
 * drawer's place only when its append lands, so a cursor read in the tick a turn ends would stop one reply short,
 * and the next open would hand `agy` that reply as another model's turn.
 */

/**
 * Saves `agy`'s place where it applies, after the rows queued so far are written. Who may save is settled when asked:
 * a session letting go of its `agy` forgets `live` in the same tick as it asks for the closing turn's cursor.
 */
async function advanceSessionCursor(state: AcpSessionState, live: LiveSession): Promise<void> {
  const stage = state.sessionMapStage;
  // Another generation adopting, or a discarded one writing late, must not touch the durable map or the stage.
  const isHolder = (stage?.live ?? state.live) === live;
  await live.drawer.flushTranscript();
  if (!isHolder) {
    return;
  }
  const entry: AcpSessionMapping = {
    agySessionId: live.agySessionId,
    lastSyncedUuid: live.drawer.parentUuid,
    ...pendingHistoryOf(live.pendingHistoryAfter),
  };
  if (stage !== undefined) {
    if (state.sessionMapStage === stage) {
      stage.latest = entry;
      return;
    }
    // The adoption ended while the rows were written: a published one left `live` held, a discarded one did not.
    if (state.live !== live) {
      return;
    }
  }
  await state.deps.sessionMap?.write(live.sessionId, entry);
}

/**
 * Advances the cursor without the caller waiting for it, logging a write failure. The write is kept on the session
 * as work under way, so a close waits for the closing turn's cursor as it does for a reply still being written.
 */
function writeSessionCursor(state: AcpSessionState, live: LiveSession): void {
  const written = advanceSessionCursor(state, live).catch((error: unknown) => {
    state.deps.log(`seatd-pipe: session map write failed: ${describeError(error)}`);
  });
  trackImmediate(state, written);
}

export { advanceSessionCursor, writeSessionCursor };
