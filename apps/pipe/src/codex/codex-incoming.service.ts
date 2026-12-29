import { messageOf } from "@seatd/protocol/thrown-error";
import type { JsonRecord } from "../acp/acp.types.ts";
import { contextSizeOf } from "../acp/acp-control.policy.ts";
import { namingEvery, readerOf } from "../acp/acp-every-name.policy.ts";
import { recordField, stringField } from "../acp/acp-json.policy.ts";
import type { CodexConnection, CodexLineState, CodexState } from "./codex.types.ts";
import { retireResolvedAsk } from "./codex-asks.service.ts";
import { endCommand, noteAgentStep, noteCommandStarted } from "./codex-background.service.ts";
import { addCommandOutput, openCommandOutput, settleCommandOutput } from "./codex-command-output.service.ts";
import { compactCodexThread } from "./codex-compaction.service.ts";
import { detachDeadCodexSession } from "./codex-events.service.ts";
import { readIncoming } from "./codex-incoming-order.service.ts";
import { handleCodexRequest } from "./codex-incoming-request.service.ts";
import { endNamedTurn, startNamedTurn } from "./codex-incoming-turns.service.ts";
import { itemShownOf } from "./codex-items.policy.ts";
import type { LiveLine, RequestLine } from "./codex-live-line.service.ts";
import { loggedNoticeLineOf, type NoticeDecision, noticeDecisionOf } from "./codex-notifications.policy.ts";
import { endStep, noteStepStarted } from "./codex-stop-step.service.ts";
import { planToldOf, settingsToldOf } from "./codex-told.policy.ts";
import { noteTurnError } from "./codex-turn-completion.service.ts";
import { codexUsageOf } from "./codex-usage.policy.ts";

/*
 * Every line `codex app-server` sends, handled as its method's row says (`codex-notifications.policy.ts`). A line
 * belongs to the Codex that sent it: it is handled only while that Codex is the session's, as a `LiveLine`
 * (`codex-live-line.service.ts`), and a handler is given the session without its current Codex (`CodexLineState`), so
 * it cannot reach a Codex the line did not come from.
 */

function itemOf(line: LiveLine): JsonRecord {
  return recordField(line.params, "item") ?? {};
}

function startItem(state: CodexLineState, line: LiveLine): void {
  const entry = itemOf(line);
  const shown = itemShownOf(entry);
  const id = stringField(entry, "id");
  if (shown.kind === "card" && id !== undefined) {
    line.live.drawer.onUpdate(shown.cardOf(id, entry));
    if (shown.isCommand) {
      openCommandOutput(state, entry);
    }
    if (!(shown.isCommand && noteCommandStarted(line, id))) {
      noteStepStarted(line, id);
    }
  }
}

function finishItem(state: CodexLineState, line: LiveLine): void {
  const entry = itemOf(line);
  const id = stringField(entry, "id");
  const shown = itemShownOf(entry);
  if (shown.kind !== "card" || id === undefined) {
    return;
  }
  endStep(state, line.live, id);
  const printed = stringField(entry, "aggregatedOutput");
  if (shown.isCommand && printed !== undefined) {
    settleCommandOutput(state, id, printed);
  }
  const done = shown.resultOf(entry);
  if (noteAgentStep(line.live, entry, done.isError)) {
    // A restart may have waited for the subagent (`codex-restart.service.ts`).
    state.wake();
  }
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
  if (line.agent !== undefined) {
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
    state.preCompactionTokens ??= contextSizeOf(state.lastUsage);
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

type Handler = (state: CodexLineState, line: LiveLine, decision: NoticeDecision) => Promise<void> | undefined;

/** Draws the words of the session's own thread. A subagent's are for the thread that started it, not the person. */
function drawWords(line: LiveLine, sessionUpdate: "agent_message_chunk" | "agent_thought_chunk"): void {
  if (line.agent === undefined) {
    line.live.drawer.onUpdate({ sessionUpdate, content: { text: stringField(line.params, "delta") ?? "" } });
  }
}

/** A subagent compacts its own thread, which the session's transcript holds nothing of. */
function compactionOf(
  state: CodexLineState,
  line: LiveLine,
  via: "item" | "notice",
): Promise<void> | undefined {
  if (line.agent !== undefined) {
    return undefined;
  }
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
        drawWords(line, "agent_message_chunk");
      },
    ],
    [
      "thought",
      (_state: CodexLineState, line: LiveLine): undefined => {
        drawWords(line, "agent_thought_chunk");
      },
    ],
    [
      "item-started",
      (state: CodexLineState, line: LiveLine): undefined => {
        startItem(state, line);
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
      "command-output",
      (state: CodexLineState, line: LiveLine): undefined => {
        const id = stringField(line.params, "itemId");
        const delta = stringField(line.params, "delta");
        if (id !== undefined && delta !== undefined) {
          addCommandOutput(state, id, delta);
        }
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
      (state: CodexLineState, line: LiveLine): Promise<void> | undefined =>
        compactionOf(state, line, "notice"),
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
        retireResolvedAsk(state, line.live.connection, line.params.requestId);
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

/** A line of a Codex still being started: what it asks is asked, and what it asks no longer is withdrawn. */
function takeStartingLine(state: CodexLineState, line: RequestLine): void {
  if (line.id !== undefined) {
    handleCodexRequest(state, line, line.id);
  } else if (noticeDecisionOf(line.method).kind === "request-resolved") {
    retireResolvedAsk(state, line.connection, line.params.requestId);
  }
}

function drainCodexIncoming(state: CodexState, connection: CodexConnection): void {
  void (async (): Promise<void> => {
    try {
      await readIncoming(state, connection, { dispatch: dispatchCodexLine, takeStarting: takeStartingLine });
    } catch (error: unknown) {
      state.deps.log(`seatd-pipe --codex: incoming stream failed: ${messageOf(error)}`);
    }
    detachDeadCodexSession(state, connection);
    // What it ran ended with it, so a question about ending that has nothing left to ask.
    state.wake();
  })().catch((error: unknown) => {
    state.deps.log(`seatd-pipe --codex: incoming drain failed: ${messageOf(error)}`);
    detachDeadCodexSession(state, connection);
  });
}

export { drainCodexIncoming };
