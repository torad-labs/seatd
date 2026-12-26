import { notificationFrame } from "./acp-notifications.policy.ts";
import type { AcpSessionState } from "./acp-session-mcp.service.ts";

/** Shows the person, in the session itself, what became otherwise than they asked. */
function warnPerson(state: AcpSessionState, content: string): void {
  const sessionId = state.live?.sessionId ?? state.resumeSessionId ?? state.earlySessionId;
  state.deps.writeLine(
    notificationFrame(sessionId, state.deps.uuid(), {
      subtype: "informational",
      level: "warning",
      content,
    }),
  );
}

export { warnPerson };
