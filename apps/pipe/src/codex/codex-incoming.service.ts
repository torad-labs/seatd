import type { AcpConnection, JsonRecord, JsonValue, ToolCard } from "../acp/acp.types.ts";
import { canUseToolRequest } from "../acp/acp-control-frames.policy.ts";
import { describeError } from "../acp/acp-error.policy.ts";
import { namingEvery, readerOf } from "../acp/acp-every-name.policy.ts";
import { recordField, stringField } from "../acp/acp-json.policy.ts";
import type { CodexState, LiveCodex } from "./codex.types.ts";
import { compactCodexThread } from "./codex-compaction.service.ts";
import { detachDeadCodexSession, JSON_RPC_INTERNAL_ERROR } from "./codex-events.service.ts";
import { codexItemResultOf, itemShownOf } from "./codex-items.policy.ts";
import { type NoticeDecision, noticeDecisionOf } from "./codex-notifications.policy.ts";
import { unpromptedDecisionOf } from "./codex-permission.policy.ts";
import { requestDecisionOf } from "./codex-server-requests.policy.ts";
import { completeNamedTurn, noteTurnError } from "./codex-turn-completion.service.ts";
import { turnOutcomeOf } from "./codex-turn-outcomes.policy.ts";
import { codexUsageOf, contextTokensOf } from "./codex-usage.policy.ts";

/*
 * Every line `codex app-server` sends, handled as its method's row says (`codex-notifications.policy.ts`). A line
 * belongs to the Codex that sent it: it is handled only while that Codex is the session's, as a `LiveLine` that
 * carries it, and only `liveLineOf` makes one, so a handler cannot reach a Codex the line did not come from. A line
 * from a Codex the session has let go is dropped; a request on it is refused on its own connection.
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
}

/** The line `message` from `connection`, when that connection is the session's Codex. */
function liveLineOf(state: CodexState, connection: AcpConnection, message: JsonRecord): LiveLine | undefined {
  const { live } = state;
  const method = stringField(message, "method");
  if (live?.connection !== connection || method === undefined) {
    return undefined;
  }
  return { [CHECKED]: true, live, method, params: recordField(message, "params") ?? {}, id: message.id };
}

/** A line from a Codex the session has let go: a request on it is refused there, and nothing else happens. */
function dropStaleLine(connection: AcpConnection, message: JsonRecord): void {
  if (message.id !== undefined && stringField(message, "method") !== undefined) {
    connection.refuse(message.id, {
      code: JSON_RPC_INTERNAL_ERROR,
      message: "this Codex is no longer the session's",
    });
  }
}

function askDesktop(
  state: CodexState,
  line: LiveLine,
  asked: { readonly id: JsonValue; cardOf(params: JsonRecord): ToolCard },
): void {
  const { id } = asked;
  if (state.isDesktopInputClosed) {
    line.live.connection.respond(id, { decision: "decline" });
    return;
  }
  const decision = unpromptedDecisionOf(state.permissionMode);
  if (decision !== undefined) {
    line.live.connection.respond(id, { decision });
    return;
  }
  const questionId = state.deps.uuid();
  const toolUseId = stringField(line.params, "itemId") ?? questionId;
  state.pendingApprovals.set(questionId, id);
  state.deps.writeLine(canUseToolRequest(questionId, { toolUseId, card: asked.cardOf(line.params) }));
}

function handleCodexRequest(state: CodexState, line: LiveLine, id: JsonValue): void {
  const decision = requestDecisionOf(line.method);
  if (decision.kind === "ask") {
    askDesktop(state, line, { id, cardOf: decision.cardOf });
    return;
  }
  line.live.connection.refuse(id, {
    code: JSON_RPC_INTERNAL_ERROR,
    message: `${line.method}: ${decision.why}`,
  });
}

function itemOf(line: LiveLine): JsonRecord {
  return recordField(line.params, "item") ?? {};
}

function startItem(line: LiveLine): void {
  const entry = itemOf(line);
  const shown = itemShownOf(entry);
  const id = stringField(entry, "id");
  if (shown.kind === "card" && id !== undefined) {
    line.live.drawer.onUpdate(shown.cardOf(id, entry));
  }
}

function finishItem(line: LiveLine): void {
  const entry = itemOf(line);
  const id = stringField(entry, "id");
  if (itemShownOf(entry).kind !== "card" || id === undefined) {
    return;
  }
  const done = codexItemResultOf(entry);
  let status = "completed";
  if (done.isError) {
    status = "failed";
  }
  line.live.drawer.onUpdate({
    sessionUpdate: "tool_call_update",
    toolCallId: id,
    status,
    rawOutput: done.text,
  });
}

function updateUsage(state: CodexState, line: LiveLine): void {
  const { threadId } = line.params;
  if (threadId !== undefined && threadId !== line.live.threadId) {
    return;
  }
  const { usage, contextWindow, isCompactedSize } = codexUsageOf(line.params);
  if (contextWindow !== undefined && contextWindow > 0) {
    state.contextWindow = contextWindow;
  }
  if (usage === undefined) {
    return;
  }
  // A shrink can arrive after the compaction item. Only a new call ends the pre-compaction baseline.
  if (isCompactedSize) {
    state.preCompactionTokens ??= contextTokensOf(state.lastUsage);
  } else {
    state.preCompactionTokens = undefined;
  }
  state.lastUsage = usage;
}

/** Codex's `error` notice: once Codex will not retry, its message is the named turn's reason if it fails. */
function noteError(state: CodexState, line: LiveLine): void {
  const turnId = stringField(line.params, "turnId");
  const message = stringField(recordField(line.params, "error"), "message");
  if (line.params.willRetry !== true && turnId !== undefined && message !== undefined) {
    noteTurnError(state, turnId, message);
  }
}

function endNamedTurn(state: CodexState, line: LiveLine): void {
  const { turnId, outcome } = turnOutcomeOf(line.params);
  if (turnId === undefined) {
    state.deps.log("seatd-pipe --codex: ignoring a turn completion that names no turn");
    return;
  }
  completeNamedTurn(state, turnId, outcome);
}

type Handler = (state: CodexState, line: LiveLine, decision: NoticeDecision) => Promise<void> | undefined;

function compactionOf(state: CodexState, line: LiveLine, via: "item" | "notice"): Promise<void> {
  return compactCodexThread(state, line.live, { turnId: stringField(line.params, "turnId"), via });
}

/** What each decision does with a notice; a compaction returns the promise of writing it. */
const HANDLERS = readerOf<NoticeDecision["kind"], Handler>(
  namingEvery<NoticeDecision["kind"], Handler>()([
    [
      "text",
      (_state: CodexState, line: LiveLine): undefined => {
        line.live.drawer.onUpdate({
          sessionUpdate: "agent_message_chunk",
          content: { text: stringField(line.params, "delta") ?? "" },
        });
      },
    ],
    [
      "thought",
      (_state: CodexState, line: LiveLine): undefined => {
        line.live.drawer.onUpdate({
          sessionUpdate: "agent_thought_chunk",
          content: { text: stringField(line.params, "delta") ?? "" },
        });
      },
    ],
    [
      "item-started",
      (_state: CodexState, line: LiveLine): undefined => {
        startItem(line);
      },
    ],
    [
      "item-completed",
      (state: CodexState, line: LiveLine): Promise<void> | undefined => {
        if (itemShownOf(itemOf(line)).kind === "compaction") {
          return compactionOf(state, line, "item");
        }
        finishItem(line);
        return undefined;
      },
    ],
    [
      "usage",
      (state: CodexState, line: LiveLine): undefined => {
        updateUsage(state, line);
      },
    ],
    [
      "turn-completed",
      (state: CodexState, line: LiveLine): undefined => {
        endNamedTurn(state, line);
      },
    ],
    [
      "turn-error",
      (state: CodexState, line: LiveLine): undefined => {
        noteError(state, line);
      },
    ],
    ["compacted", (state: CodexState, line: LiveLine): Promise<void> => compactionOf(state, line, "notice")],
    [
      "logged",
      (state: CodexState, line: LiveLine, decision: NoticeDecision): undefined => {
        if (decision.kind === "logged") {
          state.deps.log(`seatd-pipe --codex: codex sent ${line.method}: ${decision.why}`);
        }
      },
    ],
    [
      "unknown",
      (state: CodexState, line: LiveLine, decision: NoticeDecision): undefined => {
        if (decision.kind === "unknown" && !line.live.unknownNoticesLogged.has(line.method)) {
          line.live.unknownNoticesLogged.add(line.method);
          state.deps.log(`seatd-pipe --codex: codex sent ${line.method}: ${decision.why}`);
        }
      },
    ],
    ["not-shown", (): undefined => undefined],
  ]),
);

/**
 * Handles one line from the session's Codex. A compaction returns the promise of writing it, and nothing after it is
 * handled until it is written, so no later step is drawn before the boundary.
 */
function dispatchCodexLine(state: CodexState, line: LiveLine): Promise<void> | undefined {
  if (line.id !== undefined) {
    handleCodexRequest(state, line, line.id);
    return undefined;
  }
  const decision = noticeDecisionOf(line.method);
  return HANDLERS(decision.kind)(state, line, decision);
}

function drainCodexIncoming(state: CodexState, connection: AcpConnection): void {
  void (async (): Promise<void> => {
    try {
      for await (const message of connection.incoming()) {
        const line = liveLineOf(state, connection, message);
        if (line === undefined) {
          dropStaleLine(connection, message);
        } else {
          await dispatchCodexLine(state, line);
        }
      }
    } catch (error: unknown) {
      state.deps.log(`seatd-pipe --codex: incoming stream failed: ${describeError(error)}`);
    }
    detachDeadCodexSession(state, connection);
  })().catch((error: unknown) => {
    state.deps.log(`seatd-pipe --codex: incoming drain failed: ${describeError(error)}`);
    detachDeadCodexSession(state, connection);
  });
}

export { drainCodexIncoming };
