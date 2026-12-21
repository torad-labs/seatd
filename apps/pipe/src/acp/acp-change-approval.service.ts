import type { CallApproval, JsonRecord, ToolCard } from "./acp.types.ts";
import { permissionInputKey, refusalWordsOf } from "./acp-card-decision.policy.ts";
import { isJsonRecord, recordField, stringField } from "./acp-json.policy.ts";
import { askOwnCard } from "./acp-own-card.service.ts";
import type { AcpSessionState } from "./acp-session-mcp.service.ts";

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

/** Presents the refused call's card to Desktop; resolves the card's approval once the person approves it. */
function requestChangeApproval(
  state: AcpSessionState,
  options: {
    readonly serverName: string;
    readonly toolName: string;
    readonly input: JsonRecord;
    readonly signal: AbortSignal;
  },
): Promise<CallApproval> {
  // A launch Desktop's permissions forbid stays forbidden on its second pass, whenever the rule arrived.
  const isForbidden = (): boolean =>
    options.serverName === "ccd_session" &&
    options.toolName === "start_session" &&
    state.launchRules?.isDenied === true;
  if (isForbidden()) {
    return Promise.resolve(refusalWordsOf({ kind: "prohibited" }, "change"));
  }
  if (state.permissionMode === "dontAsk") {
    return Promise.resolve("This call requires Desktop approval, but dontAsk prevents a request.");
  }
  const card: ToolCard = {
    name: `mcp__${options.serverName}__${options.toolName}`,
    title: cardTitleOf(options.serverName, options.toolName),
    input: options.input,
    trackedTask: undefined,
    mcpServerName: options.serverName,
  };
  return askOwnCard(state, {
    subject: "change",
    card,
    inputKey: permissionInputKey(options.input),
    signal: options.signal,
    fallbackTimeoutMs: CHANGE_APPROVAL_TIMEOUT_MS,
    isForbidden,
  });
}

function cardTitleOf(serverName: string, toolName: string): string {
  return `Desktop tool ${serverName}/${toolName}`;
}

/** The second pass after Desktop refuses an unapproved call: the person's approval, then one retry. */
function approveRefusedCall(
  state: AcpSessionState,
  request: { readonly serverName: string; readonly message: JsonRecord; readonly signal: AbortSignal },
): Promise<CallApproval> {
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
