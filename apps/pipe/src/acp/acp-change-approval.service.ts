import type { JsonRecord, ToolCard } from "./acp.types.ts";
import { closeCard } from "./acp-card-close.service.ts";
import { canUseToolRequest, controlCancelRequest } from "./acp-control-frames.policy.ts";
import { tellSessionState } from "./acp-desktop-state.service.ts";
import { isJsonRecord, recordField, stringField } from "./acp-json.policy.ts";
import { canUseToolMcpMetadataOf } from "./acp-mcp-cards.policy.ts";
import type { AcpSessionState } from "./acp-session-mcp.service.ts";
import { afterCardWait, permissionInputKey } from "./acp-start-session-approval.service.ts";

/*
 * The fresh approval Desktop demands for a change of its own (`ccd_settings`, `ccd_session`, any Desktop SDK tool that
 * is ask-first there): the call's own card, presented under `can_use_tool`, answered by the person. One allow runs the
 * call once; a dismissal, an expiry or a different change approved refuses it with the reason Desktop gave, so nothing
 * runs changed behind the person's back. Used only as a second pass, after Desktop refused a call that ran without a
 * card (`acp-mcp-bridge.adapter.ts`), so auto-approved tools never see a card.
 */

const CHANGE_APPROVAL_TIMEOUT_MS = 120_000;

/*
 * Desktop's own line for a call whose approval step never ran, verbatim from the cross-repo `start_session` failure:
 * it states the step did not run for this call, which is positive evidence no card was presented for this attempt.
 * Desktop's other line ("No approval ... reached the app ... the card was dismissed or expired") reports a dismissed
 * or expired card and is indistinguishable from an explicit rejection, so it stays final and never re-prompts; an
 * unknown failure, a cancellation or any other text does not match either. A retried call carries the same arguments
 * as the refused one.
 */
const MISSING_APPROVAL_SIGNAL = /approval step did not run/iu;

function toolTextOf(reply: JsonRecord | undefined): string | undefined {
  const result = recordField(reply, "result");
  if (result === undefined || !isJsonRecord(result)) {
    return undefined;
  }
  if (result.isError !== true) {
    return undefined;
  }
  const { content: rawContent } = result;
  let content: readonly unknown[] = [];
  if (Array.isArray(rawContent)) {
    content = rawContent;
  }
  for (const entry of content) {
    let text: string | undefined;
    if (isJsonRecord(entry)) {
      text = stringField(entry, "text");
    }
    if (text !== undefined) {
      return text;
    }
  }
  return undefined;
}

/** Whether the reply is Desktop's refusal affirming the approval step never ran for this call; anything else is not. */
function isApprovalRefusal(reply: JsonRecord | undefined): boolean {
  const text = toolTextOf(reply);
  return text !== undefined && MISSING_APPROVAL_SIGNAL.test(text);
}

/** Presents the refused call's card to Desktop; resolves true once the person approves it. */
function requestChangeApproval(
  state: AcpSessionState,
  options: {
    readonly serverName: string;
    readonly toolName: string;
    readonly input: JsonRecord;
    readonly signal: AbortSignal;
  },
): Promise<true | string> {
  const { live } = state;
  if (live === undefined || state.isClosed || options.signal.aborted) {
    return Promise.resolve("Session approval cancelled: the requesting session is no longer active.");
  }
  if (state.permissionMode === "dontAsk") {
    return Promise.resolve("This call requires Desktop approval, but dontAsk prevents a request.");
  }
  const requestId = state.deps.uuid();
  const toolUseId = `change_${requestId}`;
  const card: ToolCard = {
    name: `mcp__${options.serverName}__${options.toolName}`,
    title: cardTitleOf(options.serverName, options.toolName),
    input: options.input,
    trackedTask: undefined,
    mcpServerName: options.serverName,
  };
  const deferred = Promise.withResolvers<true | string>();
  const resolved = (decision: true | string): void => {
    let outcome = decision;
    if (options.signal.aborted || state.isClosed || state.live !== live) {
      outcome = "Session approval cancelled: the requesting session is no longer active.";
    }
    let note: string;
    if (outcome === true) {
      note = "Approved.";
    } else {
      note = outcome;
    }
    live.drawer.completeSyntheticToolUse(toolUseId, note, {
      isError: outcome !== true,
    });
    deferred.resolve(outcome);
  };
  const inputKey = permissionInputKey(options.input);
  state.pendingPermissions.set(requestId, { kind: "change", inputKey, toolUseId, resolve: resolved });
  const cancel = (): void => {
    if (closeCard(state, requestId) !== undefined) {
      state.deps.writeLine(controlCancelRequest(requestId));
      if (!state.isClosed && state.live === live) {
        tellSessionState(state);
      }
      resolved("Desktop change approval timed out.");
    }
  };
  const stopTimer = afterCardWait(state, CHANGE_APPROVAL_TIMEOUT_MS, cancel);
  options.signal.addEventListener("abort", cancel, { once: true });
  if (state.isTurnRunning) {
    state.hasTurnDrawnOutput = true;
  }
  live.drawer.presentToolCard(toolUseId, card);
  tellSessionState(state, live);
  state.deps.writeLine(
    canUseToolRequest(requestId, {
      toolUseId,
      card,
      ...canUseToolMcpMetadataOf(options.serverName, state, "desktop"),
    }),
  );
  return deferred.promise.finally((): void => {
    stopTimer();
    options.signal.removeEventListener("abort", cancel);
  });
}

function cardTitleOf(serverName: string, toolName: string): string {
  return `Desktop tool ${serverName}/${toolName}`;
}

/** The second pass after Desktop refuses an unapproved call: the person's approval, then one retry. */
function approveRefusedCall(
  state: AcpSessionState,
  request: { readonly serverName: string; readonly message: JsonRecord; readonly signal: AbortSignal },
): Promise<true | string> {
  const params = recordField(request.message, "params");
  const toolName = stringField(params, "name");
  const input = recordField(params, "arguments");
  if (toolName === undefined || input === undefined) {
    return Promise.resolve("Desktop session arguments must be an object.");
  }
  return requestChangeApproval(state, {
    serverName: request.serverName,
    toolName,
    input,
    signal: request.signal,
  });
}

export { approveRefusedCall, isApprovalRefusal };
