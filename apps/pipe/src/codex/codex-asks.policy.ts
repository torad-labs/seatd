import type { JsonRecord, ToolCard } from "../acp/acp.types.ts";
import { type CardCall, cardOutcomeOf } from "../acp/acp-card-decision.policy.ts";
import { arrayField, isJsonRecord, recordField, stringField, wireObject } from "../acp/acp-json.policy.ts";
import type { AskAnswer, CodexAsk } from "./codex-asks.types.ts";

/*
 * What Codex asks the person, as Desktop is asked it, and Desktop's answer as Codex takes it: leave for a step, more
 * access, and what a connector asks. Its own questions are `codex-questions.policy.ts`. The shapes are codex-cli
 * 0.170.0's (`codex app-server generate-json-schema`): `McpServerElicitationRequest*`, `PermissionsRequestApproval*` and
 * the two approvals' `decision`.
 */

/** Codex asks leave for a connector's tool call as an elicitation whose `_meta` says it is that, not a question. */
const APPROVAL_KIND = "codex_approval_kind";
const TOOL_CALL_APPROVAL = "mcp_tool_call";

/** An approval put as one card: only an allow of the exact call shown is accepted (`cardOutcomeOf`). */
function approvalAskOf(
  card: ToolCard,
  options: { readonly accepted: JsonRecord; readonly unanswered: JsonRecord; readonly isDrawnHere: boolean },
): CodexAsk {
  return {
    shown: { kind: "card", card, isDrawnHere: options.isDrawnHere },
    accepted: options.accepted,
    unanswered: options.unanswered,
    answerOf: (response: JsonRecord, call: CardCall): AskAnswer => {
      if (cardOutcomeOf(response, call, "other").kind === "approved") {
        return { reply: options.accepted, text: "Allowed.", isError: false };
      }
      return { reply: options.unanswered, text: "Not allowed.", isError: true };
    },
  };
}

/** A step of Codex's own (a command, a change of files), which waits for leave to run. */
function stepApprovalOf(card: ToolCard): CodexAsk {
  return approvalAskOf(card, {
    accepted: { decision: "accept" },
    unanswered: { decision: "decline" },
    isDrawnHere: false,
  });
}

/** A place as Codex names one: a path, a pattern, or a folder it knows by a name of its own. */
function placeOf(entry: JsonRecord): string {
  const path = recordField(entry, "path");
  const special = recordField(path, "value");
  const named = stringField(path, "path") ?? stringField(path, "pattern") ?? stringField(special, "path");
  const place = named ?? stringField(special, "kind") ?? "";
  const subpath = stringField(special, "subpath");
  if (subpath === undefined) {
    return place;
  }
  return `${place}/${subpath}`;
}

/** The access asked for, one part each: the network, and each place with what may be done there. */
function accessPartsOf(permissions: JsonRecord): readonly string[] {
  const parts: string[] = [];
  if (recordField(permissions, "network")?.enabled === true) {
    parts.push("network");
  }
  const files = recordField(permissions, "fileSystem");
  const entries = arrayField(files, "entries").filter(isJsonRecord);
  parts.push(...entries.map((entry) => `${stringField(entry, "access") ?? "access"} ${placeOf(entry)}`));
  for (const access of ["read", "write"]) {
    parts.push(...arrayField(files, access).map((place) => `${access} ${String(place)}`));
  }
  return [...new Set(parts)];
}

/** Codex asks for more access than its sandbox gives: allowed, it is given exactly what it asked, for this turn. */
function accessAskOf(params: JsonRecord): CodexAsk {
  const permissions = recordField(params, "permissions") ?? {};
  const card: ToolCard = {
    name: "codex_permissions",
    input: wireObject([
      ["reason", stringField(params, "reason")],
      ["permissions", permissions],
    ]),
    title: `Give Codex access: ${accessPartsOf(permissions).join(", ")}`,
    trackedTask: undefined,
  };
  return approvalAskOf(card, {
    accepted: { permissions, scope: "turn" },
    unanswered: { permissions: {}, scope: "turn" },
    isDrawnHere: true,
  });
}

/**
 * What Codex asks, and below it what the call it asks leave for was given, as Codex's own client shows it. A subagent's
 * call after the turn is drawn nowhere else, so this is all the person sees of it.
 */
function approvalMessageOf(message: string, meta: JsonRecord | undefined): string {
  const given = arrayField(meta, "tool_params_display").filter(isJsonRecord);
  if (given.length === 0) {
    return message;
  }
  const lines = given.map((param) => {
    const value = stringField(param, "value") ?? JSON.stringify(param.value);
    return `${stringField(param, "display_name")}: ${value}`;
  });
  return `${message}\n\n${lines.join("\n")}`;
}

/** A connector asks the person something, or Codex asks leave for a connector's tool call in the same shape. */
function elicitationAskOf(params: JsonRecord): CodexAsk {
  const meta = recordField(params, "_meta");
  const isApproval = meta?.[APPROVAL_KIND] === TOOL_CALL_APPROVAL;
  let message = stringField(params, "message") ?? "";
  let accepted: JsonRecord | undefined;
  let unanswered: JsonRecord = { action: "cancel" };
  if (isApproval) {
    message = approvalMessageOf(message, meta);
    accepted = { action: "accept" };
    unanswered = { action: "decline" };
  }
  return {
    shown: {
      kind: "elicitation",
      elicitation: {
        serverName: stringField(params, "serverName") ?? "",
        message,
        mode: stringField(params, "mode") ?? "form",
        url: stringField(params, "url"),
        elicitationId: stringField(params, "elicitationId"),
        requestedSchema: params.requestedSchema,
      },
    },
    accepted,
    unanswered,
    answerOf: (response: JsonRecord): AskAnswer => {
      const body = recordField(response, "response");
      const action = stringField(body, "action");
      if (action === "accept") {
        return {
          reply: wireObject([
            ["action", action],
            ["content", body?.content],
          ]),
          text: action,
          isError: false,
        };
      }
      if (action === "decline") {
        return { reply: { action }, text: action, isError: true };
      }
      return { reply: unanswered, text: "cancel", isError: true };
    },
  };
}

export { accessAskOf, elicitationAskOf, stepApprovalOf };
