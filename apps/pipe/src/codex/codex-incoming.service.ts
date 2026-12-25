import type { JsonRecord, JsonValue, ToolCard } from "../acp/acp.types.ts";
import { permissionInputKey } from "../acp/acp-card-decision.policy.ts";
import { canUseToolRequest } from "../acp/acp-control-frames.policy.ts";
import { describeError } from "../acp/acp-error.policy.ts";
import { namingEvery, readerOf } from "../acp/acp-every-name.policy.ts";
import { recordField, stringField } from "../acp/acp-json.policy.ts";
import type { CodexConnection, CodexLineState, CodexState } from "./codex.types.ts";
import { endCommand, noteCommandStarted, releaseCommands } from "./codex-background.service.ts";
import { compactCodexThread } from "./codex-compaction.service.ts";
import {
  detachDeadCodexSession,
  JSON_RPC_INTERNAL_ERROR,
  retireResolvedApproval,
} from "./codex-events.service.ts";
import { readIncoming } from "./codex-incoming-order.service.ts";
import { sendOwedStop } from "./codex-interrupt.service.ts";
import { itemShownOf } from "./codex-items.policy.ts";
import type { LiveLine } from "./codex-live-line.service.ts";
import { loggedNoticeLineOf, type NoticeDecision, noticeDecisionOf } from "./codex-notifications.policy.ts";
import { unpromptedDecisionOf } from "./codex-permission.policy.ts";
import { requestDecisionOf } from "./codex-server-requests.policy.ts";
import { planToldOf, settingsToldOf } from "./codex-told.policy.ts";
import { completeNamedTurn, markTurnStarted, noteTurnError } from "./codex-turn-completion.service.ts";
import { turnOutcomeOf } from "./codex-turn-outcomes.policy.ts";
import { codexUsageOf, contextTokensOf } from "./codex-usage.policy.ts";

/*
 * Every line `codex app-server` sends, handled as its method's row says (`codex-notifications.policy.ts`). A line
 * belongs to the Codex that sent it: it is handled only while that Codex is the session's, as a `LiveLine`
 * (`codex-live-line.service.ts`), and a handler is given the session without its current Codex (`CodexLineState`), so
 * it cannot reach a Codex the line did not come from.
 */

function askDesktop(
  state: CodexLineState,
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
  const card = asked.cardOf(line.params);
  state.pendingApprovals.set(questionId, {
    rpcId: id,
    connection: line.live.connection,
    toolUseId,
    inputKey: permissionInputKey(card.input),
  });
  state.deps.writeLine(canUseToolRequest(questionId, { toolUseId, card }));
}

function handleCodexRequest(state: CodexLineState, line: LiveLine, id: JsonValue): void {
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
    noteCommandStarted(line.live, entry);
  }
}

function finishItem(state: CodexLineState, line: LiveLine): void {
  const entry = itemOf(line);
  const id = stringField(entry, "id");
  const shown = itemShownOf(entry);
  if (shown.kind !== "card" || id === undefined) {
    return;
  }
  const done = shown.resultOf(entry);
  if (endCommand(line.live, id, done)) {
    // A restart may have waited for the command to end (`codex-restart.service.ts`).
    state.wake();
    return;
  }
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

function updateUsage(state: CodexLineState, line: LiveLine): void {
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
function noteError(state: CodexLineState, line: LiveLine): void {
  const turnId = stringField(line.params, "turnId");
  const message = stringField(recordField(line.params, "error"), "message");
  if (line.params.willRetry !== true && turnId !== undefined && message !== undefined) {
    noteTurnError(state, turnId, message);
  }
}

/** Codex started the turn it names: a stop owed to it is sent now, on the Codex that runs it. */
function startNamedTurn(state: CodexLineState, line: LiveLine): void {
  const turnId = stringField(recordField(line.params, "turn"), "id");
  if (turnId === undefined) {
    state.deps.log("seatd-pipe --codex: ignoring a turn start that names no turn");
    return;
  }
  markTurnStarted(state, turnId);
  sendOwedStop(state, line.live);
}

function endNamedTurn(state: CodexLineState, line: LiveLine): void {
  const { turnId, outcome } = turnOutcomeOf(line.params);
  if (turnId === undefined) {
    state.deps.log("seatd-pipe --codex: ignoring a turn completion that names no turn");
    return;
  }
  if (state.activeTurnId?.value === turnId) {
    releaseCommands(line.live);
  }
  completeNamedTurn(state, turnId, outcome);
}

type Handler = (state: CodexLineState, line: LiveLine, decision: NoticeDecision) => Promise<void> | undefined;

function compactionOf(state: CodexLineState, line: LiveLine, via: "item" | "notice"): Promise<void> {
  return compactCodexThread(state, line.live, {
    turnId: stringField(line.params, "turnId"),
    via,
    isStillLive: line.isStillLive,
  });
}

/** What each decision does with a notice; a compaction returns the promise of writing it. */
const HANDLERS = readerOf<NoticeDecision["kind"], Handler>(
  namingEvery<NoticeDecision["kind"], Handler>()([
    [
      "text",
      (_state: CodexLineState, line: LiveLine): undefined => {
        line.live.drawer.onUpdate({
          sessionUpdate: "agent_message_chunk",
          content: { text: stringField(line.params, "delta") ?? "" },
        });
      },
    ],
    [
      "thought",
      (_state: CodexLineState, line: LiveLine): undefined => {
        line.live.drawer.onUpdate({
          sessionUpdate: "agent_thought_chunk",
          content: { text: stringField(line.params, "delta") ?? "" },
        });
      },
    ],
    [
      "item-started",
      (_state: CodexLineState, line: LiveLine): undefined => {
        startItem(line);
      },
    ],
    [
      "item-completed",
      (state: CodexLineState, line: LiveLine): Promise<void> | undefined => {
        if (itemShownOf(itemOf(line)).kind === "compaction") {
          return compactionOf(state, line, "item");
        }
        finishItem(state, line);
        return undefined;
      },
    ],
    [
      "usage",
      (state: CodexLineState, line: LiveLine): undefined => {
        updateUsage(state, line);
      },
    ],
    [
      "turn-started",
      (state: CodexLineState, line: LiveLine): undefined => {
        startNamedTurn(state, line);
      },
    ],
    [
      "turn-completed",
      (state: CodexLineState, line: LiveLine): undefined => {
        endNamedTurn(state, line);
      },
    ],
    [
      "turn-error",
      (state: CodexLineState, line: LiveLine): undefined => {
        noteError(state, line);
      },
    ],
    [
      "compacted",
      (state: CodexLineState, line: LiveLine): Promise<void> => compactionOf(state, line, "notice"),
    ],
    [
      "plan",
      (state: CodexLineState, line: LiveLine): undefined => {
        state.deps.writeLine(planToldOf(line, state.deps.uuid()));
      },
    ],
    [
      "settings",
      (state: CodexLineState, line: LiveLine): undefined => {
        state.deps.writeLine(settingsToldOf(line, state.deps.uuid()));
      },
    ],
    [
      "logged",
      (state: CodexLineState, line: LiveLine, decision: NoticeDecision): undefined => {
        if (decision.kind === "logged") {
          state.deps.log(loggedNoticeLineOf(line.method, decision.why, line.params));
        }
      },
    ],
    [
      "unknown",
      (state: CodexLineState, line: LiveLine, decision: NoticeDecision): undefined => {
        if (decision.kind === "unknown" && !line.live.unknownNoticesLogged.has(line.method)) {
          line.live.unknownNoticesLogged.add(line.method);
          state.deps.log(`seatd-pipe --codex: codex sent ${line.method}: ${decision.why}`);
        }
      },
    ],
    [
      "request-resolved",
      (state: CodexLineState, line: LiveLine): undefined => {
        retireResolvedApproval(state, line.live.connection, line.params.requestId);
      },
    ],
    ["not-shown", (): undefined => undefined],
  ]),
);

/**
 * A compaction returns the promise of writing the boundary. Drawing and asking stay ordered behind it.
 */
function dispatchCodexLine(state: CodexLineState, line: LiveLine): Promise<void> | undefined {
  if (line.id !== undefined) {
    handleCodexRequest(state, line, line.id);
    return undefined;
  }
  const decision = noticeDecisionOf(line.method);
  return HANDLERS(decision.kind)(state, line, decision);
}

function drainCodexIncoming(state: CodexState, connection: CodexConnection): void {
  void (async (): Promise<void> => {
    try {
      await readIncoming(state, connection, dispatchCodexLine);
    } catch (error: unknown) {
      state.deps.log(`seatd-pipe --codex: incoming stream failed: ${describeError(error)}`);
    }
    detachDeadCodexSession(state, connection);
    // What it ran ended with it, so a question about ending that has nothing left to ask.
    state.wake();
  })().catch((error: unknown) => {
    state.deps.log(`seatd-pipe --codex: incoming drain failed: ${describeError(error)}`);
    detachDeadCodexSession(state, connection);
  });
}

export { drainCodexIncoming };
