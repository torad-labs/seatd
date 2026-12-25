import type { JsonRecord, JsonValue } from "../acp/acp.types.ts";
import { namingEvery, readerOf } from "../acp/acp-every-name.policy.ts";
import { recordField, stringField } from "../acp/acp-json.policy.ts";
import type { CodexConnection, CodexState, LiveCodex } from "./codex.types.ts";
import { loggedNoticeLineOf, noticeDecisionOf } from "./codex-notifications.policy.ts";
import { JSON_RPC_INTERNAL_ERROR } from "./codex-protocol.policy.ts";

/*
 * A line `codex app-server` sent, taken as the session's: a `LiveLine` carries the Codex that sent it, and only
 * `liveLineOf` makes one, when that Codex is the session's, so whatever handles the line acts on the Codex it came
 * from and no other. A line from a Codex still being started, or one the session has let go, is dropped; a request on
 * it is refused on its own connection, saying which, and a notice the session logs (a warning) is still logged with
 * what Codex said, since logging it acts on no Codex: a starting Codex warns as it opens its thread.
 */

const CHECKED: unique symbol = Symbol("a line from the Codex the session is using");

interface LiveLine {
  readonly [CHECKED]: true;
  /** The Codex that sent the line, which was the session's when the line was taken. */
  readonly live: LiveCodex;
  readonly method: string;
  readonly params: JsonRecord;
  /** The request's id, for a request; a notice has none. */
  readonly id: JsonValue | undefined;
  /** The thread of the subagent the line is of; undefined when it is of the session's own thread. */
  readonly agent: string | undefined;
  /** Whether the Codex that sent the line is still the session's, for a handler that waited on something. */
  isStillLive(): boolean;
}

/**
 * Why a line is not handled: it names no method (it is neither a request nor a notice), its Codex is still being
 * started for the session, which takes none of its lines until `ensureLiveCodex` has opened its thread, or the session
 * has let that Codex go (it died, or the session closed).
 */
type NotLive = { readonly kind: "unnamed" } | { readonly kind: "starting" } | { readonly kind: "let-go" };

const UNNAMED: NotLive = { kind: "unnamed" };
const STARTING: NotLive = { kind: "starting" };
const LET_GO: NotLive = { kind: "let-go" };

/** What a request on a line that is not handled is refused with, for why it is not. */
const NOT_LIVE_REFUSALS = readerOf<NotLive["kind"], string>(
  namingEvery<NotLive["kind"], string>()([
    ["unnamed", "a line naming no method is neither a request nor a notice"],
    ["starting", "this Codex is still starting: the session takes its requests once its thread is open"],
    ["let-go", "this Codex is no longer the session's"],
  ]),
);

/** A notice from a Codex the session does not take lines from: logged as it would be, when it is one that is logged. */
function logNotLiveNotice(state: CodexState, message: JsonRecord, method: string): void {
  const decision = noticeDecisionOf(method);
  if (message.id === undefined && decision.kind === "logged") {
    state.deps.log(loggedNoticeLineOf(method, decision.why, recordField(message, "params") ?? {}));
  }
}

/** A line the session does not handle: a request on it is refused there, saying why, and nothing else happens. */
function dropNotLiveLine(connection: CodexConnection, message: JsonRecord, notLive: NotLive): undefined {
  if (message.id !== undefined && stringField(message, "method") !== undefined) {
    connection.refuse(message.id, {
      code: JSON_RPC_INTERNAL_ERROR,
      message: NOT_LIVE_REFUSALS(notLive.kind),
    });
  }
}

/**
 * The line `message` from `connection`, when that connection is the session's Codex; else it is dropped, and a
 * request on it refused saying why. While the session has no Codex, a connection that has never been the session's is
 * the one being started; one that has been was let go.
 */
function liveLineOf(
  state: CodexState,
  from: { readonly connection: CodexConnection; readonly hasBeenLive: boolean },
  message: JsonRecord,
): LiveLine | undefined {
  const { live } = state;
  const method = stringField(message, "method");
  if (method === undefined) {
    return dropNotLiveLine(from.connection, message, UNNAMED);
  }
  if (live === undefined && !from.hasBeenLive) {
    logNotLiveNotice(state, message, method);
    return dropNotLiveLine(from.connection, message, STARTING);
  }
  if (live?.connection !== from.connection) {
    logNotLiveNotice(state, message, method);
    return dropNotLiveLine(from.connection, message, LET_GO);
  }
  const params = recordField(message, "params") ?? {};
  let agent = stringField(params, "threadId");
  if (agent === live.threadId) {
    agent = undefined;
  }
  return {
    [CHECKED]: true,
    live,
    method,
    params,
    id: message.id,
    agent,
    isStillLive: (): boolean => state.live === live,
  };
}

export type { LiveLine };
export { liveLineOf };
