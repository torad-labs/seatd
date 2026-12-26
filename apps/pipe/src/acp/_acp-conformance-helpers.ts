import type { LineStream, SessionHarness } from "./_acp-fake.ts";
import { askOf, createFakeAgy, ROSTER_RESULT, updateOf } from "./_acp-fake-connection.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { AgentAnswer, JsonRecord, SdkMessageForwarder } from "./acp.types.ts";
import { isJsonRecord, recordField, stringField, wireObject } from "./acp-json.policy.ts";
import type { OwnMcpServer } from "./acp-mcp-status.types.ts";

/*
 * Shared scripted `agy` responder and Desktop wire helpers for `acp-protocol-conformance.integration.test.ts`.
 */

/** A server `agy` has of its own, which a session given it can be asked to reconnect. */
const OWN_SERVER: OwnMcpServer = { name: "qown", transport: "http", isDisabled: false };

interface RequestNames {
  readonly model?: string;
  readonly taskId?: string;
  /** The server of Desktop's own the session has, if any. */
  readonly sdkServer?: string;
}

/** What a request of each subtype carries besides it; a subtype not here carries nothing. */
function requestFieldsBySubtype(names: RequestNames): ReadonlyMap<string, JsonRecord> {
  const serverName = names.sdkServer ?? OWN_SERVER.name;
  const servers = [names.sdkServer ?? []].flat().map((name) => [name, { type: "sdk", name }]);
  return new Map<string, JsonRecord>([
    ["set_model", { model: names.model ?? "claude-antigravity--gem-4-argon" }],
    ["set_permission_mode", { mode: "acceptEdits" }],
    ["cancel_async_message", wireObject([["message_uuid", "msg-none"]])],
    ["stop_task", wireObject([["task_id", names.taskId ?? "task-live-1"]])],
    ["get_task_output", wireObject([["task_id", names.taskId ?? "task-live-1"]])],
    [
      "update_queued_message",
      wireObject([
        ["message_uuid", "msg-none"],
        ["priority", "now"],
      ]),
    ],
    ["background_tasks", wireObject([["tool_use_id", "toolu-none"]])],
    ["set_message_waiting", { waiting: true }],
    ["rename_session", { title: "Conformance Check" }],
    ["rewind_conversation", wireObject([["target_message_uuid", "msg-none"]])],
    ["side_question", { question: "What runs now?" }],
    ["generate_session_title", { description: "Check the wire" }],
    ["mcp_set_servers", { servers: Object.fromEntries(servers) }],
    ["mcp_reconnect", { serverName }],
    ["mcp_toggle", { serverName, enabled: true }],
    ["add_directory", wireObject([["mount_path", "/workspace/added"]])],
    ["set_cwd", { path: "/workspace/other" }],
    // As Desktop pushes an effort: with the session's Ultracode setting beside it.
    ["apply_flag_settings", { settings: { effortLevel: "high", ultracode: false } }],
  ]);
}

function requestBodyForSubtype(subtype: string, names: RequestNames = {}): JsonRecord {
  return { subtype, ...requestFieldsBySubtype(names).get(subtype) };
}

function frameSummaryOf(frame: JsonRecord): string {
  const type = stringField(frame, "type") ?? "unknown";
  if (type === "system") {
    const subtype = stringField(frame, "subtype") ?? "";
    const state = stringField(frame, "state");
    if (state !== undefined) {
      return `system/${subtype}:${state}`;
    }
    return `system/${subtype}`;
  }
  if (type === "control_response") {
    const resp = recordField(frame, "response");
    return `control_response:${stringField(resp, "request_id") ?? ""}:${stringField(resp, "subtype") ?? ""}`;
  }
  if (type === "control_request") {
    const req = recordField(frame, "request");
    return `control_request:${stringField(req, "subtype") ?? ""}`;
  }
  if (type === "result") {
    return `result:${stringField(frame, "subtype") ?? ""}`;
  }
  return type;
}

function findCliControl(emitted: readonly JsonRecord[], subtype: string): JsonRecord | undefined {
  return emitted.find(
    (line) =>
      stringField(line, "type") === "control_request" &&
      stringField(recordField(line, "request"), "subtype") === subtype,
  );
}

async function answerCliControl(
  harness: SessionHarness,
  stdin: LineStream,
  subtype: string,
  responseBody: JsonRecord,
): Promise<void> {
  await waitUntil(() => findCliControl(harness.emitted, subtype) !== undefined);
  const req = findCliControl(harness.emitted, subtype);
  stdin.push({
    type: "control_response",
    response: wireObject([
      ["subtype", "success"],
      ["request_id", stringField(req, "request_id") ?? ""],
      ["response", responseBody],
    ]),
  });
}

function buildReplayAgy(options: {
  getHarness(): SessionHarness;
  getForward(): SdkMessageForwarder | undefined;
  readonly secondTurnDone: PromiseWithResolvers<AgentAnswer>;
  onPrompt(count: number): void;
}): ReturnType<typeof createFakeAgy> {
  let promptCount = 0;
  return createFakeAgy(async (method: string, _params: JsonRecord, fake): Promise<AgentAnswer> => {
    if (method === "open") {
      return { kind: "result", result: ROSTER_RESULT };
    }
    if (method !== "prompt") {
      return { kind: "result", result: {} };
    }
    promptCount += 1;
    options.onPrompt(promptCount);
    if (promptCount > 1) {
      return await options.secondTurnDone.promise;
    }
    fake.emit(
      askOf({
        toolCallId: "toolu-1",
        title: "Run git status",
        kind: "execute",
        rawInput: { command: "git status -s" },
      }),
    );
    await waitUntil(() => findCliControl(options.getHarness().emitted, "can_use_tool") !== undefined);
    const forward = options.getForward();
    if (forward !== undefined) {
      await Promise.resolve(
        forward("ccd_turn", {
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "update_plan", arguments: { advance: true } },
        }),
      );
    }
    fake.emit(
      updateOf({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "Working tree is clean and the plan is updated." },
      }),
    );
    return { kind: "result", result: { stopReason: "end_turn" } };
  });
}

function requireFrame(frame: JsonRecord | undefined, label: string): JsonRecord {
  if (frame === undefined) {
    throw new Error(`Expected corpus frame missing: ${label}`);
  }
  return frame;
}

function appFramesOf(corpus: readonly { readonly dir: string; readonly frame?: unknown }[]): {
  findControl(subtype: string): JsonRecord;
  readonly users: readonly JsonRecord[];
} {
  const frames: JsonRecord[] = [];
  for (const entry of corpus) {
    if (entry.dir === "app->cli" && isJsonRecord(entry.frame)) {
      frames.push(entry.frame);
    }
  }
  return {
    findControl: (subtype: string): JsonRecord =>
      requireFrame(
        frames.find((frame) => stringField(recordField(frame, "request"), "subtype") === subtype),
        subtype,
      ),
    users: frames.filter((frame) => stringField(frame, "type") === "user"),
  };
}

function lifecycleMilestonesOf(emitted: readonly JsonRecord[]): readonly string[] {
  return emitted
    .map(frameSummaryOf)
    .filter(
      (summary) =>
        summary.startsWith("control_response:") ||
        summary.startsWith("control_request:") ||
        summary === "system/init" ||
        summary.startsWith("system/session_state_changed:") ||
        summary.startsWith("result:"),
    );
}

export {
  answerCliControl,
  appFramesOf,
  buildReplayAgy,
  findCliControl,
  frameSummaryOf,
  lifecycleMilestonesOf,
  OWN_SERVER,
  requestBodyForSubtype,
  requireFrame,
};
