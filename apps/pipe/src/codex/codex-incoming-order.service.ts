import type { JsonRecord } from "../acp/acp.types.ts";
import { describeError } from "../acp/acp-error.policy.ts";
import type { CodexConnection, CodexLineState, CodexState } from "./codex.types.ts";
import { detachDeadCodexSession } from "./codex-events.service.ts";
import { type LiveLine, liveLineOf, type RequestLine, startingLineOf } from "./codex-live-line.service.ts";
import { noticeDecisionOf } from "./codex-notifications.policy.ts";

/** What takes the lines: those of the session's Codex, and those of one still being started. */
interface LineTakers {
  dispatch(state: CodexLineState, line: LiveLine): Promise<void> | undefined;
  takeStarting(state: CodexLineState, line: RequestLine): void;
}

/**
 * Keep reading during a compaction. A resolution can withdraw a visible card immediately or cancel
 * a request still behind the boundary. Never replay a resolution against a later reuse of its id.
 */
function defer(queued: JsonRecord[], message: JsonRecord, line: LiveLine): boolean {
  if (line.id !== undefined || noticeDecisionOf(line.method).kind !== "request-resolved") {
    queued.push(message);
    return true;
  }
  const at = queued.findIndex((pending) => pending.id !== undefined && pending.id === line.params.requestId);
  if (at >= 0) {
    queued.splice(at, 1);
  }
  return false;
}

async function readIncoming(
  state: CodexState,
  connection: CodexConnection,
  { dispatch, takeStarting }: LineTakers,
): Promise<void> {
  const queued: JsonRecord[] = [];
  const from = { connection, hasBeenLive: false };
  let writing: Promise<void> | undefined;

  /** Recheck ownership at dispatch: another Codex may have replaced this one while the rollout was read. */
  async function finish(boundary: Promise<void>): Promise<void> {
    await boundary;
    while (queued.length > 0) {
      const message = queued.shift();
      if (message !== undefined) {
        const line = liveLineOf(state, from, message);
        if (line !== undefined) {
          const next = dispatch(state, line);
          if (next !== undefined) {
            return finish(next);
          }
        }
      }
    }
    writing = undefined;
  }
  function accept(message: JsonRecord): void {
    const starting = startingLineOf(state, from, message);
    if (starting !== undefined) {
      takeStarting(state, starting);
      return;
    }
    const line = liveLineOf(state, from, message);
    if (line === undefined) {
      return;
    }
    from.hasBeenLive = true;
    if (writing !== undefined && defer(queued, message, line)) {
      return;
    }
    const boundary = dispatch(state, line);
    if (boundary !== undefined) {
      writing = finish(boundary).catch((error: unknown) => {
        state.deps.log(`seatd-pipe --codex: compaction failed: ${describeError(error)}`);
        queued.length = 0;
        detachDeadCodexSession(state, connection);
      });
    }
  }
  for await (const message of connection.incoming()) {
    accept(message);
  }
  await writing;
}

export { readIncoming };
