import type { AcpSessionState } from "./acp-session-mcp.service.ts";

/** Tells the trace what the session's `agy` is to run with: when it is taken in, and at each change it took. */
function tellSettings(state: AcpSessionState): void {
  const { live, currentModel: model, currentEffort: effort = null, permissionMode: mode } = state;
  if (live !== undefined) {
    state.interaction.turnOutput(live.connection, {
      kind: "settings",
      status: "session",
      settings: { model, effort, mode },
    });
  }
}

export { tellSettings };
