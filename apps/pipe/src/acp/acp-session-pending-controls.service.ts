import type { AcpSessionDeps, JsonRecord } from "./acp.types.ts";
import { controlError } from "./acp-control-frames.policy.ts";
import { recordField, stringField } from "./acp-json.policy.ts";
import type { AcpSessionState } from "./acp-session-mcp.service.ts";

/*
 * Desktop's control requests that have not been answered yet, by request id and count: a request becomes one when
 * dispatched, and a control response written on the session answers one. Any still owed when the session closes are
 * answered there, so a handler cut short by close never leaves Desktop waiting.
 */

const pendingByDeps = new WeakMap<AcpSessionDeps, Map<string, number>>();

function noteAnswered(pending: Map<string, number>, line: JsonRecord): void {
  if (stringField(line, "type") !== "control_response") {
    return;
  }
  const id = stringField(recordField(line, "response"), "request_id");
  if (id === undefined) {
    return;
  }
  const count = pending.get(id) ?? 0;
  if (count === 0) {
    return;
  }
  if (count === 1) {
    pending.delete(id);
  } else {
    pending.set(id, count - 1);
  }
}

function withPendingControls(deps: AcpSessionDeps): AcpSessionDeps {
  const pending = new Map<string, number>();
  const write = deps.writeLine;
  const wrapped: AcpSessionDeps = {
    ...deps,
    writeLine: (line: JsonRecord): void => {
      noteAnswered(pending, line);
      write(line);
    },
  };
  pendingByDeps.set(wrapped, pending);
  return wrapped;
}

/** Notes one Desktop control request line sent under `requestId`, which is owed an answer. */
function noteControlRequest(state: AcpSessionState, requestId: string): void {
  const pending = pendingByDeps.get(state.deps);
  if (pending === undefined) {
    return;
  }
  pending.set(requestId, (pending.get(requestId) ?? 0) + 1);
}

/** Answers each Desktop control request whose handler could not reply before the session closed. */
function answerPendingControls(state: AcpSessionState): void {
  const pending = pendingByDeps.get(state.deps);
  if (pending === undefined) {
    return;
  }
  for (const [requestId, count] of [...pending]) {
    for (let owed = 0; owed < count; owed += 1) {
      state.deps.writeLine(controlError(requestId, "session closed before the request was answered"));
    }
  }
}

export { answerPendingControls, noteControlRequest, withPendingControls };
