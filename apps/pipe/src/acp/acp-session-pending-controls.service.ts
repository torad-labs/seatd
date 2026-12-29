import type { AcpSessionDeps, JsonRecord } from "./acp.types.ts";
import { CLOSED_UNANSWERED } from "./acp-control.policy.ts";
import { controlError } from "./acp-control-frames.policy.ts";
import { recordField, stringField } from "./acp-json.policy.ts";
import type { AcpSessionState } from "./acp-session-mcp.service.ts";

/*
 * Desktop's control requests that have not been answered yet, by request id and count: a request becomes one when
 * dispatched, and a control response written on the session answers one. Any still owed when the session closes are
 * answered there, so a handler cut short by close never leaves Desktop waiting. A handler that already knows its
 * answer's reason by then (what `agy` said when it refused the change) notes it for as long as it runs, and close
 * answers with that. The note is the handler's own, never its id's: a request sent again under the same id, which no
 * handler took up, is answered with the general sentence, not with what an earlier one under that id learned.
 */

interface PendingControls {
  readonly pending: Map<string, number>;
  /** Requests the close fallback answered; a handler's later reply for one is not forwarded. */
  readonly closed: Set<string>;
  /** What close answers requests with, from each handler still running that holds its reason, by request id. */
  readonly closeAnswers: Map<string, (() => string | undefined)[]>;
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

/** The controls `state`'s deps were wrapped with, as every session's are. */
function controlsOf(state: AcpSessionState): PendingControls {
  const controls = pendingByDeps.get(state.deps);
  if (controls === undefined) {
    throw new Error("the session's deps were not wrapped by withPendingControls");
  }
  return controls;
}

/** Notes one Desktop control request line sent under `requestId`, which is owed an answer. */
function noteControlRequest(state: AcpSessionState, requestId: string): void {
  const controls = controlsOf(state);
  controls.closed.delete(requestId);
  controls.pending.set(requestId, (controls.pending.get(requestId) ?? 0) + 1);
}

/**
 * Close answers the request under `requestId` that the caller is handling, if still owed, with what `answer` says
 * then, when it says anything, until the caller calls the release returned, once it has answered.
 */
function noteCloseAnswer(
  state: AcpSessionState,
  requestId: string,
  answer: () => string | undefined,
): () => void {
  const controls = controlsOf(state);
  const answers = controls.closeAnswers.get(requestId) ?? [];
  answers.push(answer);
  controls.closeAnswers.set(requestId, answers);
  return (): void => {
    const held = (controls.closeAnswers.get(requestId) ?? []).filter(
      (other: () => string | undefined): boolean => other !== answer,
    );
    if (held.length === 0) {
      controls.closeAnswers.delete(requestId);
    } else {
      controls.closeAnswers.set(requestId, held);
    }
  };
}

/** Answers each Desktop control request whose handler could not reply before the session closed, once. */
function answerPendingControls(state: AcpSessionState): void {
  const controls = controlsOf(state);
  for (const [requestId, count] of [...controls.pending]) {
    const answers = controls.closeAnswers.get(requestId) ?? [];
    for (let owed = 0; owed < count; owed += 1) {
      controls.write(controlError(requestId, answers[owed]?.() ?? CLOSED_UNANSWERED));
    }
    controls.closed.add(requestId);
  }
  controls.pending.clear();
  controls.closeAnswers.clear();
}

export { answerPendingControls, noteCloseAnswer, noteControlRequest, withPendingControls };
