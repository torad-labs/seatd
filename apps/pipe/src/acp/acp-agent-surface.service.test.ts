import { expect, test } from "bun:test";
import {
  type Disposition,
  ELICITATION_PARAMS,
  METHOD_NOT_FOUND,
  PERMISSION_PARAMS,
  type SurfaceRow,
  URL_ELICITATION_PARAMS,
  updateParams,
} from "./_acp-agent-surface-rows.ts";
import type { AgentReply } from "./_acp-fake.ts";
import {
  agentReplies,
  closeAndSettle,
  frameKeyOf,
  initialize,
  liveAgent,
  settle,
  startModelSession,
} from "./_acp-model-world.ts";
import type { JsonRecord } from "./acp.types.ts";
import { wireObject } from "./acp-json.policy.ts";

/*
 * Every message an ACP agent can send the client, driven once through the real translator in the middle of a running
 * turn, and what became of it: forwarded to Desktop (as which frames, beyond what the same turn sends without it),
 * answered, refused, or dropped. A row's declared disposition is the contract; a message the translator drops passes
 * only when its row says it is dropped, why, and where the translator decides it.
 */

const ROW_ID = 501;
/** A cite names a translator file and a line in it. */
const CITE = /^[\w.\-]+\.ts:\d+$/v;
const SHOWN_FIELDS = "acp-notifications.policy.ts:64";
const NOTICE_FIELDS = "acp-notifications.policy.ts:73";
const SHOWS_NOTHING = "a notice shows only a `message` or `text` field, and this one carries neither";
const NO_FIELD: Disposition = { kind: "dropped", reason: SHOWS_NOTHING, cite: SHOWN_FIELDS };
const NO_NOTICE: Disposition = { kind: "dropped", reason: SHOWS_NOTHING, cite: NOTICE_FIELDS };
const INFORMATIONAL: Disposition = { kind: "forwarded", frames: ["system/informational"] };
/** The client offers neither a file system nor a terminal: `initialize` advertises elicitation alone. */
const REFUSED: Disposition = { kind: "refused", code: METHOD_NOT_FOUND };
/** One drawn message: its `assistant` frame and the six stream events of its content block. */
const DRAWN: readonly string[] = ["assistant", ...Array.from({ length: 6 }, () => "stream_event")];
/** A question card: the tool call drawn, the state change, and the card cancelled when the session ends unanswered. */
const ASKED: readonly string[] = [
  ...DRAWN,
  "control_cancel_request",
  "control_request:can_use_tool",
  "system/session_state_changed",
  "user",
];

function request(method: string, params: JsonRecord | undefined, label = ""): SurfaceRow {
  return { method, isRequest: true, params, label };
}

function update(kind: string): SurfaceRow {
  return { method: "session/update", isRequest: false, params: updateParams(kind), label: kind };
}

function notification(method: string, params: JsonRecord, label = ""): SurfaceRow {
  return { method, isRequest: false, params, label };
}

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
      reason:
        "the person's own words, which Desktop already shows; the turn's drawer draws no branch for them",
      cite: "acp-turn.service.ts:196",
    },
  ],
  [update("agent_message_chunk"), { kind: "forwarded", frames: DRAWN }],
  [update("agent_thought_chunk"), { kind: "forwarded", frames: [...DRAWN, "system/thinking_tokens"] }],
  [update("tool_call"), { kind: "forwarded", frames: [...DRAWN, "user"] }],
  [update("tool_call_update"), { kind: "forwarded", frames: ["user"] }],
  [update("plan"), INFORMATIONAL],
  [update("plan_update"), NO_FIELD],
  [update("plan_removed"), NO_FIELD],
  [update("available_commands_update"), { kind: "forwarded", frames: ["system/commands_changed"] }],
  [update("current_mode_update"), INFORMATIONAL],
  [update("config_option_update"), INFORMATIONAL],
  [update("session_info_update"), { kind: "forwarded", frames: ["system/session_title_changed"] }],
  [
    update("usage_update"),
    {
      kind: "dropped",
      reason: "the context size it carries is kept for get_context_usage; nothing is shown",
      cite: "acp-session-notices.service.ts:43",
    },
  ],
  [update("notice"), INFORMATIONAL],
  [update("compaction_update"), NO_FIELD],
  [update("compaction_summary_chunk"), NO_FIELD],
  [update("subagent_update"), NO_FIELD],
  [update("session_message"), NO_FIELD],
  [update("session_message_chunk"), NO_FIELD],
  [update("future_update_kind"), INFORMATIONAL],
  [update("future_silent_kind"), NO_FIELD],
  [notification("elicitation/complete", { elicitationId: "e-1" }), NO_NOTICE],
  [notification("auth/status_update", { status: "ok" }), NO_NOTICE],
  [notification("$/cancel_request", { requestId: 9 }), NO_NOTICE],
  [notification("notifications/message", { level: "info", data: "A log line." }), INFORMATIONAL],
  [notification("_vendor/note", { message: "Shown." }, "with a message"), INFORMATIONAL],
  [notification("_vendor/note", { detail: "Not shown." }, "with nothing to show"), NO_NOTICE],
];

interface Outcome {
  readonly row: string;
  readonly added: readonly string[];
  readonly missing: readonly string[];
  readonly reply: string;
}

function messageOf(row: SurfaceRow): JsonRecord {
  let id: number | undefined;
  if (row.isRequest) {
    id = ROW_ID;
  }
  return wireObject([
    ["jsonrpc", "2.0"],
    ["id", id],
    ["method", row.method],
    ["params", row.params],
  ]);
}

/** One session with a turn running: `row` is sent in the middle of it, or nothing is, for the baseline. */
async function framesOf(row: SurfaceRow | undefined): Promise<{
  readonly frames: readonly string[];
  readonly replies: readonly AgentReply[];
}> {
  const world = startModelSession();
  initialize(world, "init");
  await settle(world);
  world.stdin.push({ type: "user", uuid: "u-1", message: { role: "user", content: "hello" } });
  await settle(world);
  if (row !== undefined) {
    liveAgent(world)?.emit(messageOf(row));
    await settle(world);
  }
  await closeAndSettle(world);
  await world.session;
  return {
    frames: world.harness.emitted.map(frameKeyOf),
    replies: agentReplies(world).filter((reply) => reply.id === ROW_ID),
  };
}

function byText(left: string, right: string): number {
  return left.localeCompare(right);
}

/** What is in `from` and not in `other`, counted: a frame sent twice where the baseline sends it once is added once. */
function lessOf(from: readonly string[], other: readonly string[]): readonly string[] {
  const left = [...other];
  const less: string[] = [];
  for (const key of from) {
    const at = left.indexOf(key);
    if (at < 0) {
      less.push(key);
    } else {
      left.splice(at, 1);
    }
  }
  return less.sort(byText);
}

function replyName(replies: readonly AgentReply[]): string {
  const [only] = replies;
  if (replies.length !== 1 || only === undefined) {
    return `${replies.length} replies`;
  }
  if ("code" in only) {
    return `refused ${only.code}`;
  }
  return "result";
}

function rowName(row: SurfaceRow): string {
  return `${row.method} ${row.label}`.trim();
}

function declaredOutcome(row: SurfaceRow, disposition: Disposition): Outcome {
  const named = { row: rowName(row), added: [], missing: [] };
  if (disposition.kind === "forwarded") {
    return { ...named, added: [...disposition.frames].sort(byText), reply: disposition.reply ?? "0 replies" };
  }
  if (disposition.kind === "answered") {
    return { ...named, reply: "result" };
  }
  if (disposition.kind === "refused") {
    return { ...named, reply: `refused ${disposition.code}` };
  }
  return { ...named, reply: "0 replies" };
}

function isCited(disposition: Disposition): boolean {
  return disposition.kind !== "dropped" || (disposition.reason.length > 0 && CITE.test(disposition.cite));
}

test("every message an ACP agent can send is forwarded, answered, refused or dropped as its row declares", async () => {
  const baseline = await framesOf(undefined);
  const observed: Outcome[] = [];
  for (const [row] of SURFACE) {
    const seen = await framesOf(row);
    observed.push({
      row: rowName(row),
      added: lessOf(seen.frames, baseline.frames),
      missing: lessOf(baseline.frames, seen.frames),
      reply: replyName(seen.replies),
    });
  }
  expect(observed).toEqual(SURFACE.map(([row, disposition]) => declaredOutcome(row, disposition)));
  expect(SURFACE.filter(([, disposition]) => !isCited(disposition)).map(([row]) => rowName(row))).toEqual([]);
});
