import type { JsonRecord, ToolCard } from "./acp.types.ts";
import { canUseToolRequest, controlCancelRequest } from "./acp-control-frames.policy.ts";
import { sessionStateChangedFrame } from "./acp-frames.policy.ts";
import { isJsonRecord, recordField, stringField } from "./acp-json.policy.ts";
import { canUseToolMcpMetadataOf } from "./acp-mcp-cards.policy.ts";
import type { AcpSessionState } from "./acp-session-mcp.service.ts";
import { permissionInputKey } from "./acp-start-session-approval.service.ts";

/*
 * The fresh approval Desktop demands for a change of its own (`ccd_settings`, `ccd_session`, any Desktop SDK tool that
 * is ask-first there): the call's own card, presented under `can_use_tool`, answered by the person. One allow runs the
 * call once; a dismissal, an expiry or a different change approved refuses it with the reason Desktop gave, so nothing
 * runs changed behind the person's back. Used only as a second pass, after Desktop refused a call that ran without a
 * card (`acp-mcp-bridge.adapter.ts`), so auto-approved tools never see a card.
 */

const CHANGE_APPROVAL_TIMEOUT_MS = 120_000;

/*
 * Desktop's own words for a call nothing approved, verbatim from the failing calls (cross-repo `start_session`, and
 * `ccd_settings`' `set_setting`): the approval step did not run for this call, or no approval reached the app. A
 * dismissal of the card or an expiry is also reported this way, which is why the person gets one fresh card. An
 * explicit rejection, an unknown failure, a cancellation or any other text never matches, so an approved-then-denied
 * call is never re-prompted and a retried call carries the same arguments as the refused one.
 */
const MISSING_APPROVAL_SIGNALS = [
  /did not get the user's approval/iu,
  /no approval[^.\n]{0,64}reached the app/iu,
];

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

/** Whether the reply is Desktop's refusal of a call whose missing approval it reports; anything else is not. */
function isApprovalRefusal(reply: JsonRecord | undefined): boolean {
  const text = toolTextOf(reply);
  return text !== undefined && MISSING_APPROVAL_SIGNALS.some((signal) => signal.test(text));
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
    let note = outcome;
    if (outcome === true) {
      note = "Approved.";
    }
    live.drawer.completeSyntheticToolUse(toolUseId, note, {
      isError: outcome !== true,
    });
    deferred.resolve(outcome);
  };
  const inputKey = permissionInputKey(options.input);
  state.pendingPermissions.set(requestId, { kind: "change", inputKey, toolUseId, resolve: resolved });
  const cancel = (): void => {
    if (state.pendingPermissions.delete(requestId)) {
      state.deps.writeLine(controlCancelRequest(requestId));
      resolved("Desktop change approval timed out.");
    }
  };
  const timer = setTimeout(cancel, state.deps.mcpCallTimeoutMs ?? CHANGE_APPROVAL_TIMEOUT_MS);
  options.signal.addEventListener("abort", cancel, { once: true });
  if (state.isTurnRunning) {
    state.hasTurnDrawnOutput = true;
  }
  live.drawer.presentToolCard(toolUseId, card);
  state.deps.writeLine(
    sessionStateChangedFrame({ sessionId: live.sessionId, uuid: state.deps.uuid }, "requires_action"),
  );
  state.deps.writeLine(
    canUseToolRequest(requestId, {
      toolUseId,
      card,
      ...canUseToolMcpMetadataOf(options.serverName, state, "desktop"),
    }),
  );
  return deferred.promise.finally((): void => {
    clearTimeout(timer);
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
