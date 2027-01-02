import {
  type CommandLifecycleState,
  commandLifecycleFrame,
  desktopCommandUuidOf,
} from "./acp-command-lifecycle.policy.ts";
import type { LiveSession } from "./acp-open.service.ts";
import type { AcpSessionState } from "./acp-session-mcp.service.ts";
import type { QueuedUserAction } from "./acp-turn-steer.types.ts";

/*
 * Tells Desktop where a message it sent stands, as Claude Code does: `queued` once the translator took it into its
 * queue, `started` once its own turn began. A message a peer sent through `seatd` is not one Desktop sent.
 */

function tellCommandLifecycle(
  state: AcpSessionState,
  told: {
    readonly entry: QueuedUserAction;
    readonly lifecycle: CommandLifecycleState;
    readonly live?: LiveSession | undefined;
  },
): void {
  const { entry } = told;
  const uuid = desktopCommandUuidOf(entry.line);
  if (entry.peerDelivery !== undefined || uuid === undefined || uuid !== entry.uuid) {
    return;
  }
  const live = told.live ?? state.live;
  const sessionId = live?.sessionId ?? state.resumeSessionId ?? state.earlySessionId;
  state.deps.writeLine(commandLifecycleFrame(sessionId, { uuid, state: told.lifecycle }));
}

export { tellCommandLifecycle };
