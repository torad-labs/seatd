import type { AgyConnection } from "./acp.types.ts";
import { askQuestions } from "./acp-elicitation.service.ts";
import { describeError } from "./acp-error.policy.ts";
import { notificationFrame } from "./acp-notifications.policy.ts";
import { handlePermissionRequest } from "./acp-permission-request.service.ts";
import { detachDeadAcpSession, withdrawAgentRequest } from "./acp-session-detach.service.ts";
import type { AcpSessionState } from "./acp-session-mcp.service.ts";
import { handleSessionUpdate } from "./acp-session-notices.service.ts";
import { tellSettings } from "./acp-session-settings-told.service.ts";
import type { WakeupCoordinator } from "./acp-session-state.types.ts";
import type { AgyNews } from "./agy-connection.types.ts";

/*
 * Reads what `agy` says over its connection: its updates go to the context tracker, the turn drawer, the wakeup
 * coordinator and the steering state, and what it asks goes to the person.
 */

const LET_GO = "The session no longer uses this agy, so nobody can answer.";

/** `agy` runs at the effort it has: the session stops holding the level it refused, and says why. */
function takeEffortRefusal(
  state: AcpSessionState,
  refusal: Extract<AgyNews, { readonly kind: "effort_refused" }>,
): void {
  const { effort, message } = refusal;
  state.effortRefusal = { effort, message };
  if (state.currentEffort === effort) {
    state.currentEffort = undefined;
  }
  if (state.live !== undefined) {
    // An open says so itself; this one came with a later message, whose change Desktop was told is made.
    tellSettings(state);
    state.deps.writeLine(
      notificationFrame(state.live.sessionId, state.deps.uuid(), {
        subtype: "informational",
        level: "warning",
        content: `agy did not take effort ${effort}: ${message}`,
      }),
    );
  }
}

function handleAgyNews(
  state: AcpSessionState,
  wakeup: WakeupCoordinator,
  incoming: { readonly connection: AgyConnection; readonly news: AgyNews },
): void {
  const { connection, news } = incoming;
  const { live } = state;
  if (news.kind === "effort_refused") {
    if (live?.connection === connection || state.openingConnections.has(connection)) {
      takeEffortRefusal(state, news);
    }
  } else if (live?.connection !== connection) {
    if (news.kind === "ask" || news.kind === "question") {
      connection.refuse(news.id, LET_GO);
    }
  } else if (news.kind === "update") {
    handleSessionUpdate(state, wakeup, live, news.update);
  } else if (news.kind === "ask") {
    handlePermissionRequest(state, live, news);
  } else if (news.kind === "question") {
    askQuestions(state, live, news);
  } else {
    withdrawAgentRequest(state, news.id);
  }
}

function drainIncoming(state: AcpSessionState, wakeup: WakeupCoordinator, connection: AgyConnection): void {
  const iterator = connection.incoming()[Symbol.asyncIterator]();
  const step = (): void => {
    void iterator.next().then(
      (next) => {
        if (next.done) {
          detachDeadAcpSession(state, connection);
          return;
        }
        handleAgyNews(state, wakeup, { connection, news: next.value });
        step();
      },
      (error: unknown) => {
        state.deps.log(`seatd-pipe: could not follow agy: ${describeError(error)}`);
        detachDeadAcpSession(state, connection);
      },
    );
  };
  step();
}

export { drainIncoming };
