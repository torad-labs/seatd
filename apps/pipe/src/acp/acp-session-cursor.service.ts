import type { AcpSessionMapping } from "./acp.types.ts";
import { describeError } from "./acp-error.policy.ts";
import type { LiveSession } from "./acp-open.service.ts";
import { pendingHistoryOf } from "./acp-pinned-servers.policy.ts";
import type { AcpSessionState, SessionMapStage } from "./acp-session-mcp.service.ts";

/*
 * The one place the delivery cursor is saved: a self-turn ending, a prompt's place at open, a turn's end, a flushed
 * step. Each of them says only that `agy` holds all the transcript was given so far. The cursor itself is read where
 * those rows land (`TurnDrawer.savePlace`), since a row becomes the drawer's place only once its append is written:
 * read in the tick a turn ends, it stopped one reply short, and the next open handed `agy` that reply as another
 * model's turn. Nothing waits for the save but what waits for the transcript, so it holds no turn's end.
 *
 * While one `agy` generation is being adopted, its cursors land in that generation's stage instead of the durable
 * map; adoption publishes the newest staged cursor once it succeeds, and discards the stage when it fails. A cursor
 * whose rows are written only after the adoption ended goes to the durable map of one that published, and nowhere
 * after one that did not. Normal turns keep their behaviour: no stage is set, so they write the map directly.
 */

/** Saves `place` as where `agy` stands, in the stage the cursor was asked under or in the durable map. */
function saveCursor(
  state: AcpSessionState,
  live: LiveSession,
  asked: { readonly stage: SessionMapStage | undefined; readonly place: string | null },
): Promise<void> | undefined {
  const entry: AcpSessionMapping = {
    agySessionId: live.agySessionId,
    lastSyncedUuid: asked.place,
    ...pendingHistoryOf(live.pendingHistoryAfter),
  };
  const { stage } = asked;
  if (stage !== undefined && !stage.isPublished) {
    // Still being adopted, its cursor is staged; let go unpublished, the adoption took its cursors with it.
    if (state.sessionMapStage === stage) {
      stage.latest = entry;
    }
    return undefined;
  }
  return state.deps.sessionMap?.write(live.sessionId, entry).catch((error: unknown): void => {
    state.deps.log(`seatd-pipe: session map write failed: ${describeError(error)}`);
  });
}

/**
 * Has the cursor saved once the rows queued so far are written; nothing waits for it here. Who may save is settled
 * now: a session letting go of its `agy` forgets `live` in the same tick as it asks for the closing turn's cursor.
 */
function writeSessionCursor(state: AcpSessionState, live: LiveSession): void {
  const stage = state.sessionMapStage;
  // Another generation adopting, or a discarded one asking late, must not touch the durable map or the stage.
  if ((stage?.live ?? state.live) !== live) {
    return;
  }
  live.drawer.savePlace((place: string | null): Promise<void> | undefined =>
    saveCursor(state, live, { stage, place }),
  );
}

export { writeSessionCursor };
