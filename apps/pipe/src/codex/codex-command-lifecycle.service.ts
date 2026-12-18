import type { JsonRecord } from "../acp/acp.types.ts";
import {
  type CommandLifecycleState,
  commandLifecycleFrame,
  desktopCommandUuidOf,
} from "../acp/acp-command-lifecycle.policy.ts";
import type { CodexState } from "./codex.types.ts";

/*
 * Tells Desktop where a message it sent stands, as Claude Code does: `queued` once `seatd-pipe --codex` took it into
 * its queue, `started` once its own turn began.
 */

function tellCodexCommandLifecycle(
  state: CodexState,
  told: { readonly line: JsonRecord; readonly uuid: string; readonly lifecycle: CommandLifecycleState },
): void {
  const uuid = desktopCommandUuidOf(told.line);
  if (uuid === undefined || uuid !== told.uuid) {
    return;
  }
  const sessionId = state.live?.sessionId ?? state.resumeSessionId ?? state.earlySessionId;
  state.deps.writeLine(commandLifecycleFrame(sessionId, { uuid, state: told.lifecycle }));
}

export { tellCodexCommandLifecycle };
