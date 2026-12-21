import type { AcpSessionDeps, JsonRecord } from "./acp.types.ts";
import { controlError } from "./acp-control-frames.policy.ts";
import { recordField, stringField } from "./acp-json.policy.ts";
import type { AcpSessionState } from "./acp-session-mcp.service.ts";

/*
 * Desktop's control requests that have not been answered yet, by request id and count: a request becomes one when
 * dispatched, and a control response written on the session answers one. Any still owed when the session closes are
 * answered there, so a handler cut short by close never leaves Desktop waiting. A handler that already knows its
 * answer's reason by then (what `agy` said when it refused the change) notes it, and close answers with that.
 */

interface PendingControls {
  readonly pending: Map<string, number>;
  /** Requests the close fallback answered; a handler's later reply for one is not forwarded. */
  readonly closed: Set<string>;
  /** What close answers a request with, from the handler that holds its reason; the general sentence otherwise. */
  readonly closeAnswers: Map<string, () => string | undefined>;
  write(line: JsonRecord): void;
}

const pendingByDeps = new WeakMap<AcpSessionDeps, PendingControls>();

function responseIdOf(line: JsonRecord): string | undefined {
  if (stringField(line, "type") !== "control_response") {
    return undefined;
  }
  return stringField(recordField(line, "response"), "request_id");
}

function noteAnswered(controls: PendingControls, line: JsonRecord): boolean {
  const id = responseIdOf(line);
  if (id === undefined) {
    return true;
  }
  if (controls.closed.has(id)) {
    return false;
  }
  const count = controls.pending.get(id) ?? 0;
  if (count > 0) {
    if (count === 1) {
      controls.pending.delete(id);
      controls.closeAnswers.delete(id);
    } else {
      controls.pending.set(id, count - 1);
    }
  }
  return true;
}

function withPendingControls(deps: AcpSessionDeps): AcpSessionDeps {
  const write = deps.writeLine;
  const controls: PendingControls = { pending: new Map(), closed: new Set(), closeAnswers: new Map(), write };
  const wrapped: AcpSessionDeps = {
    ...deps,
    writeLine: (line: JsonRecord): void => {
      if (noteAnswered(controls, line)) {
        write(line);
      }
    },
  };
  pendingByDeps.set(wrapped, controls);
  return wrapped;
}

/** Notes one Desktop control request line sent under `requestId`, which is owed an answer. */
function noteControlRequest(state: AcpSessionState, requestId: string): void {
  const controls = pendingByDeps.get(state.deps);
  if (controls === undefined) {
    return;
  }
  controls.closed.delete(requestId);
  controls.pending.set(requestId, (controls.pending.get(requestId) ?? 0) + 1);
}

/** Close answers `requestId`, if still owed, with what `answer` says then, when it says anything. */
function noteCloseAnswer(state: AcpSessionState, requestId: string, answer: () => string | undefined): void {
  pendingByDeps.get(state.deps)?.closeAnswers.set(requestId, answer);
}

/** Answers each Desktop control request whose handler could not reply before the session closed, once. */
function answerPendingControls(state: AcpSessionState): void {
  const controls = pendingByDeps.get(state.deps);
  if (controls === undefined) {
    return;
  }
  for (const [requestId, count] of [...controls.pending]) {
    const reason =
      controls.closeAnswers.get(requestId)?.() ?? "session closed before the request was answered";
    for (let owed = 0; owed < count; owed += 1) {
      controls.write(controlError(requestId, reason));
    }
    controls.closed.add(requestId);
  }
  controls.pending.clear();
  controls.closeAnswers.clear();
}

export { answerPendingControls, noteCloseAnswer, noteControlRequest, withPendingControls };
