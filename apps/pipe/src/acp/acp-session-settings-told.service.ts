import type { AcpSessionState } from "./acp-session-mcp.service.ts";

/** Tells the trace what the session runs `agy` with: as it starts, as each `agy` is taken in, and at each change. */
function tellSettings(state: AcpSessionState): void {
  const { currentModel: model, currentEffort: effort = null, permissionMode: mode } = state;
  state.interaction.noteSettings({ model, effort, mode });
}

export { tellSettings };
