import {
  type Disposition,
  ELICITATION_PARAMS,
  METHOD_NOT_FOUND,
  PERMISSION_PARAMS,
  type SurfaceRow,
  URL_ELICITATION_PARAMS,
  updateParams,
} from "./_acp-agent-surface-rows.ts";
import type { JsonRecord } from "./acp.types.ts";

/*
 * What the translator must do with each message an ACP agent can send, row by row, for the sweep in
 * `acp-agent-surface.service.test.ts`. A dropped row carries its verdict: `intended`, with the protocol rule or the
 * translator's function that decides it, or `gap`, a known drop nobody owns (CONTRIBUTING.md lists them).
 */

/** The id of a row's request, and of a setup request. */
const ROW_ID = 501;
const SETUP_ID = 502;
const NOTICE_FIELDS = "acp-notifications.policy.ts: sessionNoticeOf, processNoticeOf";
const UNADVERTISED = "acp-open.service.ts: openLiveAcpSession (clientCapabilities)";
const INFORMATIONAL: Disposition = { kind: "forwarded", frames: ["system/informational"] };
/** The client offers neither a file system nor a terminal: `initialize` advertises elicitation forms alone. */
const REFUSED: Disposition = { kind: "refused", code: METHOD_NOT_FOUND };
/** One drawn message: its `assistant` frame and the six stream events of its content block. */
const DRAWN: readonly string[] = ["assistant", ...Array.from({ length: 6 }, () => "stream_event")];
/**
 * A question card: the tool call drawn, the state it asks of Desktop, and the card cancelled when the session ends
 * unanswered, with the state that leaves (`acp-desktop-state.service.ts`).
 */
const ASKED: readonly string[] = [
  ...DRAWN,
  "control_cancel_request",
  "control_request:can_use_tool",
  "system/session_state_changed",
  "system/session_state_changed",
  "user",
];

/** An update the ACP schema lets an agent send only to a client that advertised `capability`, which this one does not. */
function unadvertised(capability: string): Disposition {
  return {
    kind: "dropped",
    verdict: "intended",
    reason: `the ACP schema lets an agent send it only to a client that advertised \`${capability}\`; the translator does not`,
    cite: UNADVERTISED,
  };
}

function request(method: string, params: JsonRecord | undefined, label = ""): SurfaceRow {
  return { method, isRequest: true, params, label };
}

function update(kind: string): SurfaceRow {
  return { method: "session/update", isRequest: false, params: updateParams(kind), label: kind };
}

function notification(method: string, params: JsonRecord, label = ""): SurfaceRow {
  return { method, isRequest: false, params, label };
}

const NOTIFICATIONS: readonly (readonly [SurfaceRow, Disposition])[] = [
  [
    notification("elicitation/complete", { elicitationId: "e-1" }),
    {
      kind: "dropped",
      verdict: "intended",
      reason: "it completes a URL elicitation; the client offers forms alone and answers a URL one at once",
      cite: UNADVERTISED,
    },
  ],
  [
    notification("auth/status_update", { status: "ok" }),
    {
      kind: "dropped",
      verdict: "gap",
      reason:
        "agy's sign-in state never reaches Desktop: a lapsed sign-in shows only when a request then fails",
      cite: NOTICE_FIELDS,
    },
  ],
  [
    notification("$/cancel_request", { requestId: 9 }, "with nothing pending"),
    {
      kind: "dropped",
      verdict: "intended",
      reason: "the ACP schema leaves `$/` notifications free to ignore, and no request of that id is pending",
      cite: NOTICE_FIELDS,
    },
  ],
  [
    {
      ...notification(
        "$/cancel_request",
        { requestId: SETUP_ID },
        "withdrawing a pending permission request",
      ),
      setup: {
        jsonrpc: "2.0",
        id: SETUP_ID,
        method: "session/request_permission",
        params: PERMISSION_PARAMS,
      },
    },
    {
      kind: "dropped",
      verdict: "gap",
      reason:
        "agy withdrew its permission request, yet Desktop's card stays open and agy is not answered until the " +
        "person answers or the session ends",
      cite: NOTICE_FIELDS,
    },
  ],
  [notification("notifications/message", { level: "info", data: "A log line." }), INFORMATIONAL],
  [notification("_vendor/note", { message: "Shown." }, "with a message"), INFORMATIONAL],
  [
    notification("_vendor/note", { detail: "Not shown." }, "with nothing to show"),
    {
      kind: "dropped",
      verdict: "intended",
      reason:
        "ACP's extensibility rules say an unrecognized notification SHOULD be ignored; one with a message is shown",
      cite: NOTICE_FIELDS,
    },
  ],
];

const SURFACE: readonly (readonly [SurfaceRow, Disposition])[] = [
  [
    request("session/request_permission", PERMISSION_PARAMS),
    // A command line is also a task row of its own.
    { kind: "forwarded", frames: [...ASKED, "system/task_started"], reply: "result" },
  ],
  [
    request("elicitation/create", ELICITATION_PARAMS, "form"),
    { kind: "forwarded", frames: ASKED, reply: "result" },
  ],
  [request("elicitation/create", URL_ELICITATION_PARAMS, "url"), { kind: "answered" }],
  [request("fs/read_text_file", { sessionId: "s", path: "/a" }), REFUSED],
  [request("fs/write_text_file", { sessionId: "s", path: "/a", content: "" }), REFUSED],
  [request("terminal/create", { sessionId: "s", command: "ls" }), REFUSED],
  [request("terminal/output", { sessionId: "s", terminalId: "t" }), REFUSED],
  [request("terminal/release", { sessionId: "s", terminalId: "t" }), REFUSED],
  [request("terminal/wait_for_exit", { sessionId: "s", terminalId: "t" }), REFUSED],
  [request("terminal/kill", { sessionId: "s", terminalId: "t" }), REFUSED],
  [request("_vendor/ask", {}, "extension"), REFUSED],
  [request("future/new_request", {}, "unknown"), REFUSED],
  [request("session/request_permission", undefined, "without params"), REFUSED],
  [
    update("user_message_chunk"),
    {
      kind: "dropped",
      verdict: "intended",
      reason: "the person's own words: Desktop got them as the `user` frame written when the prompt was sent",
      cite: "acp-turn-prompt.service.ts: presentUserEntry; acp-turn.service.ts: handleActiveUpdate",
    },
  ],
  [update("agent_message_chunk"), { kind: "forwarded", frames: DRAWN }],
  [update("agent_thought_chunk"), { kind: "forwarded", frames: [...DRAWN, "system/thinking_tokens"] }],
  [update("tool_call"), { kind: "forwarded", frames: [...DRAWN, "user"] }],
  [update("tool_call_update"), { kind: "forwarded", frames: ["user"] }],
  [update("plan"), INFORMATIONAL],
  [update("plan_update"), unadvertised("plan")],
  [update("plan_removed"), unadvertised("plan")],
  [update("available_commands_update"), { kind: "forwarded", frames: ["system/commands_changed"] }],
  [update("current_mode_update"), INFORMATIONAL],
  [update("config_option_update"), INFORMATIONAL],
  [update("session_info_update"), { kind: "forwarded", frames: ["system/session_title_changed"] }],
  [
    update("usage_update"),
    {
      kind: "dropped",
      verdict: "intended",
      reason:
        "the context size it carries is kept for get_context_usage, by its own branch; nothing is shown",
      cite: "acp-session-notices.service.ts: handleSessionUpdate",
    },
  ],
  [update("notice"), INFORMATIONAL],
  [update("compaction_update"), unadvertised("session.compaction")],
  [update("compaction_summary_chunk"), unadvertised("session.compaction")],
  [update("subagent_update"), unadvertised("subagents")],
  [update("session_message"), unadvertised("subagents")],
  [update("session_message_chunk"), unadvertised("subagents")],
  [update("future_update_kind"), INFORMATIONAL],
  [
    update("future_silent_kind"),
    {
      kind: "dropped",
      verdict: "intended",
      reason: "a kind no ACP version defines crosses only by its display fields, and this one has none",
      cite: NOTICE_FIELDS,
    },
  ],
  ...NOTIFICATIONS,
];

export { ROW_ID, SETUP_ID, SURFACE };
