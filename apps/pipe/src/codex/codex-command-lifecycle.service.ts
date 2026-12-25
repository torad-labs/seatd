import type { JsonRecord } from "../acp/acp.types.ts";
import {
  type CommandLifecycleState,
  commandLifecycleFrame,
  desktopCommandUuidOf,
} from "../acp/acp-command-lifecycle.policy.ts";
import type { CodexState } from "./codex.types.ts";

/*
 * Tells Desktop where a message it sent stands, as Claude Code does: `queued` once `seatd-pipe --codex` took it into
 * its queue, `started` once its own turn began. Each frame carries the session id `system/init` names. Launched with
 * `--resume` or `--session-id`, that id is known from the start. Launched with neither (`--continue`), it is Codex's
 * thread, known only once Codex opens; Desktop takes the id of a frame that comes before `system/init` for the
 * session's own, so a `queued` then waits, and is told right after `system/init` for a message still waiting or being
 * given to Codex. One withdrawn, stopped or answered meanwhile is not told.
 */

/** The id `system/init` names, or will: undefined while it is still Codex's thread to give. */
function sessionIdToTell(state: CodexState): string | undefined {
  const { launch } = state.deps;
  return state.live?.sessionId ?? state.resumeSessionId ?? launch.resume ?? launch.sessionId;
}

function tellCodexCommandLifecycle(
  state: CodexState,
  told: { readonly line: JsonRecord; readonly uuid: string; readonly lifecycle: CommandLifecycleState },
): void {
  const uuid = desktopCommandUuidOf(told.line);
  if (uuid === undefined || uuid !== told.uuid) {
    return;
  }
  const sessionId = sessionIdToTell(state);
  if (sessionId === undefined) {
    state.queuedUntold.push({ line: told.line, uuid });
    return;
  }
  state.deps.writeLine(commandLifecycleFrame(sessionId, { uuid, state: told.lifecycle }));
}

/** Whether message `uuid` still waits in the queue, or is the one being given to Codex and was neither stopped nor withdrawn. */
function isStillOwed(state: CodexState, uuid: string): boolean {
  const isWaiting = state.queued.some((entry) => entry.kind === "user" && entry.uuid === uuid);
  const { inFlight } = state;
  const isGiven = inFlight?.uuid === uuid && inFlight.stage !== "stopped" && inFlight.stage !== "withdrawn";
  return isWaiting || isGiven;
}

/** Once `system/init` has named the session's id: tells `queued` for each message that waited for it. */
function tellUntoldQueued(state: CodexState): void {
  for (const held of state.queuedUntold.splice(0)) {
    if (isStillOwed(state, held.uuid)) {
      tellCodexCommandLifecycle(state, { ...held, lifecycle: "queued" });
    }
  }
}

export { tellCodexCommandLifecycle, tellUntoldQueued };
